import { imageURL, readSize } from './files.js';

const stride = 68;
const maxBytes = 20_000_000;
const concurrency = 4;

export function createStrip(nodi, select) {
  const strip = document.querySelector('#strip');
  const track = strip.firstElementChild;
  const toggle = document.querySelector('#toggle');
  const visible = new Map();
  let files = [];
  let current = 0;
  let expanded = true;
  let running = 0;

  function remove(index, cell) {
    cell.controller.abort();
    cell.button.remove();
    visible.delete(index);
  }

  async function load({ button, file, controller }) {
    const { signal } = controller;
    if (file.size == null) await readSize(nodi, file, signal);
    if (signal.aborted || !Number.isFinite(file.size) || file.size > maxBytes) return;
    const url = await imageURL(nodi, file, signal);
    if (signal.aborted) return;

    const preview = new Image();
    preview.alt = '';
    preview.fetchPriority = 'low';
    await new Promise(resolve => {
      preview.onload = () => {
        if (!signal.aborted) button.replaceChildren(preview);
        resolve();
      };
      preview.onerror = resolve;
      signal.addEventListener('abort', () => {
        preview.removeAttribute('src');
        resolve();
      }, { once: true });
      preview.src = url;
    });
  }

  function pump() {
    for (const cell of visible.values()) {
      if (running >= concurrency) break;
      if (cell.started) continue;
      cell.started = true;
      running++;
      // The placeholder stays in place if the preview cannot be read.
      load(cell).catch(() => {}).finally(() => {
        running--;
        pump();
      });
    }
  }

  function add(index) {
    const file = files[index];
    const button = document.createElement('ui-button');
    button.style.left = `${index * stride + 2}px`;
    button.title = file.name;
    button.setAttribute('aria-label', file.name);
    button.onclick = () => select(index);
    const icon = document.createElement('ui-icon');
    icon.name = 'image';
    button.append(icon);
    track.append(button);
    visible.set(index, { file, button, controller: new AbortController() });
  }

  function render() {
    const width = strip.clientWidth;
    // Each button is inset by two pixels on both sides of its slot.
    const start = Math.max(0, Math.floor((strip.scrollLeft + 2) / stride));
    const end = width && nodi.window.visible
      ? Math.min(files.length, Math.ceil((strip.scrollLeft + width - 2) / stride)) : 0;
    for (const [index, cell] of visible) {
      if (index < start || index >= end) remove(index, cell);
    }
    for (let index = start; index < end; index++) {
      if (!visible.has(index)) add(index);
      const { button } = visible.get(index);
      if (index === current) button.setAttribute('aria-current', 'true');
      else button.removeAttribute('aria-current');
    }
    pump();
  }

  function reveal() {
    const width = strip.clientWidth;
    const left = current * stride;
    if (left < strip.scrollLeft || left + stride > strip.scrollLeft + width) {
      strip.scrollLeft = left - (width - stride) / 2;
    }
    render();
  }

  function update(nextFiles, index) {
    if (nextFiles !== files) {
      for (const [key, cell] of visible) remove(key, cell);
      files = nextFiles;
      track.style.width = `${files.length * stride}px`;
      strip.scrollLeft = 0;
    }
    current = index;
    toggle.disabled = files.length <= 1;
    strip.hidden = !expanded || toggle.disabled;
    toggle.setAttribute('aria-pressed', !strip.hidden);
    reveal();
  }

  toggle.onclick = () => {
    expanded = !expanded;
    update(files, current);
  };
  strip.addEventListener('scroll', render);
  strip.addEventListener('wheel', event => {
    if (event.deltaX || event.shiftKey || strip.scrollWidth <= strip.clientWidth) return;
    event.preventDefault();
    strip.scrollLeft += event.deltaY * (event.deltaMode === 0 ? 1 : stride);
  }, { passive: false });
  new ResizeObserver(reveal).observe(strip);
  nodi.window.subscribe(render);
  return { update };
}
