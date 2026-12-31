// All targets live in the same frame. Pointer and keyboard moves share the
// same insert operation, including when only a filtered subset is visible.
export function enableMoves(workspace, move) {
  let drag;
  let target;
  let frame;
  let suppressClick = false;

  function clearTarget() {
    if (target) delete target.dataset.drop;
    target = null;
  }

  function updateTarget() {
    clearTarget();
    const { x, y, row } = drag;
    const hit = document.elementFromPoint(x, y);
    const over = hit?.closest('[data-key]');
    if (row === over || !row.isConnected) return;
    let side;
    if (over && over.parentElement === row.parentElement) {
      const rect = over.getBoundingClientRect();
      side = y < rect.top + rect.height / 2 ? 'before' : 'after';
      target = over;
    } else if (row.matches('.task') && over?.parentElement.id === 'lists') {
      target = over;
      side = 'into';
    } else if (hit?.matches('#rows, nav') && hit.contains(row)) {
      const last = row.parentElement.lastElementChild;
      if (last !== row && y >= last.getBoundingClientRect().bottom) {
        target = last;
        side = 'after';
      }
    }
    if (target) target.dataset.drop = side;
  }

  function scroll() {
    const { x, y } = drag;
    const pane = document.elementFromPoint(x, y)?.closest('.scroll');
    if (pane) {
      const { top, bottom } = pane.getBoundingClientRect();
      const delta = Math.max(0, y - bottom + 28) - Math.max(0, top + 28 - y);
      if (delta) {
        pane.scrollTop += Math.sign(delta) * Math.ceil(Math.abs(delta) / 3);
        updateTarget();
      }
    }
    frame = requestAnimationFrame(scroll);
  }

  function stop(drop = false) {
    if (!drag) return;
    const { row, pointerId, moving } = drag;
    drag = null;
    cancelAnimationFrame(frame);
    if (workspace.hasPointerCapture(pointerId)) workspace.releasePointerCapture(pointerId);
    document.body.classList.remove('dragging');
    row.classList.remove('moving');
    const destination = target;
    const side = target?.dataset.drop;
    clearTarget();
    if (moving) {
      suppressClick = true;
      if (drop && destination) move(row, destination, side);
    }
  }

  workspace.addEventListener('pointerdown', event => {
    suppressClick = false;
    if (drag || event.button !== 0 || !event.isPrimary || event.target.closest('ui-checkbox')) return;
    const row = event.target.closest('#lists > ui-list-item, .task');
    if (!row || (event.pointerType === 'touch' && !event.target.closest('.grip'))) return;
    drag = { row, pointerId: event.pointerId, x: event.clientX, y: event.clientY, moving: false };
  });

  window.addEventListener('pointermove', event => {
    if (!drag || event.pointerId !== drag.pointerId) return;
    if (!(event.buttons & 1)) return stop();
    const { clientX: x, clientY: y } = event;
    if (!drag.moving) {
      if (Math.hypot(x - drag.x, y - drag.y) <= 5) return;
      workspace.setPointerCapture(event.pointerId);
      drag.moving = true;
      drag.row.classList.add('moving');
      document.body.classList.add('dragging');
      frame = requestAnimationFrame(scroll);
    }
    drag.x = x;
    drag.y = y;
    updateTarget();
  });

  window.addEventListener('pointerup', event => {
    if (event.pointerId === drag?.pointerId) stop(event.button === 0);
  });
  window.addEventListener('pointercancel', event => {
    if (event.pointerId === drag?.pointerId) stop();
  });
  workspace.addEventListener('lostpointercapture', event => {
    if (event.target === workspace && event.pointerId === drag?.pointerId) stop();
  });
  window.addEventListener('blur', () => stop());
  workspace.addEventListener('click', event => {
    if (suppressClick && event.detail) {
      event.preventDefault();
      event.stopImmediatePropagation();
      suppressClick = false;
    }
  }, true);
  window.addEventListener('keydown', event => {
    if (event.key === 'Escape') return stop();
    if (drag || !event.altKey || !['ArrowUp', 'ArrowDown'].includes(event.key)) return;
    const row = event.target.closest('#lists > ui-list-item, .task');
    if (!row) return;
    event.preventDefault();
    const up = event.key === 'ArrowUp';
    const neighbor = up ? row.previousElementSibling : row.nextElementSibling;
    if (neighbor) move(row, neighbor, up ? 'before' : 'after');
  });
}
