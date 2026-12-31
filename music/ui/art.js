import { ErrorCode } from '/sdk/nodi.js';
import { dirname, fileKey, join, ref } from '../shared.js';
import { el, icon, nodi, stream, system } from './common.js';

const active = new Map();
const bindings = new WeakMap();
let running = 0;

async function embedded(song, signal) {
  const connection = await stream('cover', { ...ref(song), art: song.art }, signal);
  const cancel = () => connection.close();
  signal.addEventListener('abort', cancel);
  const chunks = [];
  try {
    if (signal.aborted) return;
    for (;;) {
      const chunk = await connection.read();
      if (!chunk) break;
      chunks.push(chunk);
    }
  } finally {
    signal.removeEventListener('abort', cancel);
    connection.close();
  }
  let blob = new Blob(chunks);
  if (song.art.encoding) {
    const base64 = await blob.text();
    const bytes = Uint8Array.fromBase64 ? Uint8Array.fromBase64(base64) :
      Uint8Array.from(atob(base64), char => char.charCodeAt(0));
    let start = 0;
    if (song.art.encoding === 'METADATA_BLOCK_PICTURE') {
      const view = new DataView(bytes.buffer);
      const desc = 8 + view.getUint32(4);
      start = desc + 24 + view.getUint32(desc);
    }
    blob = new Blob([bytes.subarray(start)]);
  }
  const b = new Uint8Array(await blob.slice(0, 12).arrayBuffer());
  const type = b[0] === 255 && b[1] === 216 ? 'jpeg' : b[0] === 137 && b[1] === 80 ? 'png' :
    b[0] === 71 && b[1] === 73 ? 'gif' : b[0] === 82 && b[8] === 87 ? 'webp' : null;
  if (type) return blob.slice(0, blob.size, 'image/' + type);
}

async function load(entry) {
  const { song, abort: { signal } } = entry;
  let blob;
  if (song.art) blob = await embedded(song, signal).catch(() => null);
  if (signal.aborted) return;
  if (blob) entry.url = URL.createObjectURL(blob);
  else if (song.cover) entry.url = await nodi.files.url({ device: song.device, path: song.cover });
  else if (song.standalone) {
    for (const name of ['cover.jpg', 'folder.jpg', 'front.jpg']) {
      const path = join(dirname(song.path), name);
      try {
        await system(song.device, 'stat', { path }, signal, false);
        if (!signal.aborted) entry.url = await nodi.files.url({ device: song.device, path });
        break;
      } catch (error) {
        if (error.code !== ErrorCode.NOT_FOUND) break;
      }
    }
  }
  if (!entry.url || signal.aborted) return;
  for (const image of entry.images) image.src = entry.url;
  await Promise.allSettled([...entry.images].map(image => image.decode()));
}

function pump() {
  for (const entry of active.values()) {
    if (running >= 4) break;
    if (entry.started) continue;
    entry.started = true;
    running++;
    load(entry).catch(() => {}).finally(() => { running--; pump(); });
  }
}

function release(image) {
  const { key } = bindings.get(image);
  const entry = active.get(key);
  image.removeAttribute('src');
  if (!entry?.images.delete(image) || entry.images.size) return;
  entry.abort.abort();
  if (entry.url?.startsWith('blob:')) URL.revokeObjectURL(entry.url);
  active.delete(key);
}

const observer = new IntersectionObserver(changes => {
  for (const { target: image, isIntersecting } of changes) {
    if (!isIntersecting || !image.isConnected || !nodi.window.visible) {
      release(image);
      continue;
    }
    const { song, key } = bindings.get(image);
    if (!active.has(key)) active.set(key, { song, images: new Set(), abort: new AbortController() });
    const entry = active.get(key);
    entry.images.add(image);
    if (entry.url) image.src = entry.url;
  }
  pump();
});

nodi.window.subscribe(visible => {
  for (const image of document.querySelectorAll('.tile img')) {
    if (visible) observer.observe(image);
    else {
      observer.unobserve(image);
      release(image);
    }
  }
});

export function discard(element) {
  for (const image of element.querySelectorAll('img')) {
    observer.unobserve(image);
    release(image);
  }
}

export function tile(song, symbol) {
  const box = el('span', null, { class: 'tile' });
  if (symbol) box.append(icon(symbol));
  else {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    const note = document.createElementNS(svg.namespaceURI, 'path');
    note.setAttribute('d', 'M7 6 21 3v13c0 5-8 6-8 1 0-2 2-3 6-3V7L9 9v10c0 5-8 6-8 1 0-2 2-3 6-3Z');
    svg.append(note);
    box.append(svg);
  }
  if (song?.art || song?.cover || song?.standalone) {
    const image = el('img', null, { alt: '', draggable: 'false' });
    const key = song.art ? fileKey(song) + '\0' + song.time : song.device + '\0' + (song.cover || dirname(song.path));
    bindings.set(image, { song, key });
    image.onerror = () => image.removeAttribute('src');
    if (nodi.window.visible) observer.observe(image);
    box.append(image);
  }
  return box;
}
