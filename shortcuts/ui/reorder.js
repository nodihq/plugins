import { nodi } from './common.js';

// Keep the handle in place during pointer capture. Only reorder on release.
export function reorder(handle, card, cards, move) {
  const index = () => [...cards.children].indexOf(card);
  handle.addEventListener('keydown', event => {
    if (!event.altKey || !['ArrowUp', 'ArrowDown'].includes(event.key)) return;
    event.preventDefault();
    const next = index() + (event.key === 'ArrowUp' ? -1 : 1);
    if (next < 0 || next >= cards.children.length) return;
    move(index(), next);
    nodi.window.focus(handle);
    card.scrollIntoView({ block: 'nearest' });
  });

  handle.addEventListener('pointerdown', event => {
    if (!event.isPrimary || event.button !== 0) return;
    const pane = cards.closest('.pane');
    const pointer = event.pointerId;
    const from = index();
    let to = from, y = event.clientY, frame;
    handle.setPointerCapture(pointer);
    card.classList.add('dragging');
    const others = [...cards.children].filter(c => c !== card);

    function mark() {
      if (!handle.isConnected) return;
      const rect = pane.getBoundingClientRect();
      if (y < rect.top + 25) pane.scrollTop -= 8;
      if (y > rect.bottom - 25) pane.scrollTop += 8;
      to = 0;
      for (const other of others) {
        const box = other.getBoundingClientRect();
        if (y > box.top + box.height / 2) to++;
        other.classList.remove('before', 'after');
      }
      if (to !== from) {
        if (others[to]) others[to].classList.add('before');
        else others.at(-1)?.classList.add('after');
      }
      frame = requestAnimationFrame(mark);
    }

    function end(event) {
      cancelAnimationFrame(frame);
      handle.onpointermove = handle.onpointerup = handle.onlostpointercapture = null;
      card.classList.remove('dragging');
      for (const other of others) other.classList.remove('before', 'after');
      if (event.type === 'pointerup' && to !== from) move(from, to);
    }

    handle.onpointermove = e => { y = e.clientY; };
    handle.onpointerup = end;
    handle.onlostpointercapture = end;
    mark();
  });
}
