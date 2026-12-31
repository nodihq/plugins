export function createViewport() {
  const canvas = document.querySelector('#canvas');
  const label = document.querySelector('#zoom');
  const buttons = document.querySelectorAll('#transforms ui-button');
  const fit = document.querySelector('#fit');
  const actual = document.querySelector('#actual');
  let image;
  let fitting, scale, rotation, x, y, drag;

  function bounds() {
    const vertical = rotation % 180 !== 0;
    const width = vertical ? image.naturalHeight : image.naturalWidth;
    const height = vertical ? image.naturalWidth : image.naturalHeight;
    const ratio = Math.min(canvas.clientWidth / width, canvas.clientHeight / height);
    return { width, height, ratio };
  }

  function draw() {
    if (!image || !canvas.clientWidth || !canvas.clientHeight) return;
    const { width, height, ratio } = bounds();
    if (fitting) scale = ratio;

    const maxX = Math.max(0, (width * scale - canvas.clientWidth) / 2);
    const maxY = Math.max(0, (height * scale - canvas.clientHeight) / 2);
    x = Math.max(-maxX, Math.min(maxX, x));
    y = Math.max(-maxY, Math.min(maxY, y));
    canvas.classList.toggle('movable', maxX > 0 || maxY > 0);
    image.style.transform = `translate(-50%, -50%) translate(${x}px, ${y}px) rotate(${rotation}deg) scale(${scale})`;
    const percent = scale * 100;
    label.textContent = percent < 0.1 ? '<0.1%' : `${Number(percent.toFixed(percent < 10 ? 1 : 0))}%`;
    fit.setAttribute('aria-pressed', fitting);
    actual.setAttribute('aria-pressed', !fitting && scale === 1);
  }

  function center(useFit) {
    fitting = useFit;
    scale = 1;
    x = y = 0;
    draw();
  }

  function rotate(degrees) {
    rotation = (rotation + degrees + 360) % 360;
    [x, y] = degrees > 0 ? [-y, x] : [y, -x];
    draw();
  }

  function zoom(factor, anchorX = 0, anchorY = 0) {
    if (!image) return;
    const { ratio } = bounds();
    const next = Math.min(Math.max(64, ratio * 4), Math.max(Math.min(0.05, ratio / 4), scale * factor));
    // Keep the same point on the image under the pointer.
    x = anchorX + (x - anchorX) * next / scale;
    y = anchorY + (y - anchorY) * next / scale;
    fitting = false;
    scale = next;
    draw();
  }

  canvas.addEventListener('wheel', event => {
    if (!image || !event.deltaY) return;
    event.preventDefault();
    const rect = canvas.getBoundingClientRect();
    const delta = event.deltaY * (event.deltaMode === 0 ? 1 : 32);
    zoom(1.25 ** -Math.max(-1, Math.min(1, delta / 100)),
      event.clientX - rect.left - rect.width / 2, event.clientY - rect.top - rect.height / 2);
  }, { passive: false });

  canvas.addEventListener('pointerdown', event => {
    if (event.button !== 0 || drag || !canvas.classList.contains('movable')) return;
    canvas.setPointerCapture(event.pointerId);
    drag = { id: event.pointerId, x: event.clientX - x, y: event.clientY - y };
    canvas.classList.add('dragging');
  });
  canvas.addEventListener('pointermove', event => {
    if (event.pointerId !== drag?.id) return;
    x = event.clientX - drag.x;
    y = event.clientY - drag.y;
    draw();
  });
  canvas.addEventListener('lostpointercapture', () => {
    drag = null;
    canvas.classList.remove('dragging');
  });

  fit.onclick = () => center(true);
  actual.onclick = () => center(false);
  document.querySelector('#left').onclick = () => rotate(-90);
  document.querySelector('#right').onclick = () => rotate(90);
  document.querySelector('#zoom-in').onclick = () => zoom(1.25);
  document.querySelector('#zoom-out').onclick = () => zoom(0.8);
  new ResizeObserver(draw).observe(canvas);

  function show(next) {
    if (drag) canvas.releasePointerCapture(drag.id);
    image = next;
    canvas.replaceChildren();
    canvas.classList.remove('movable');
    label.textContent = '';
    for (const button of buttons) {
      button.disabled = !image;
      button.removeAttribute('aria-pressed');
    }
    if (!image) return;
    image.draggable = false;
    image.width = image.naturalWidth;
    image.height = image.naturalHeight;
    canvas.append(image);
    rotation = 0;
    center(true);
  }

  return { show, zoom };
}
