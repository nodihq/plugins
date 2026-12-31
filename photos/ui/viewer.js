import { ErrorCode } from '/sdk/nodi.js';
import { $, call, explain, files, nodi, notice, stream, timestamp } from './api.js';

const viewer = $('#viewer'), canvas = $('#canvas'), fit = $('#fit');
const message = $('#message'), retry = $('#retry');
const details = $('#details'), info = $('#info');
const full = $('#full');
let session, controller, previewURL, image, scale, x, y, dragging, fitted;

function draw() {
  if (!image) return;
  const width = canvas.clientWidth, height = canvas.clientHeight;
  if (fitted) scale = Math.min(1, width / image.naturalWidth, height / image.naturalHeight);
  const dx = Math.max(0, (scale * image.naturalWidth - width) / 2);
  const dy = Math.max(0, (scale * image.naturalHeight - height) / 2);
  x = Math.max(-dx, Math.min(dx, x));
  y = Math.max(-dy, Math.min(dy, y));
  canvas.classList.toggle('movable', !!(dx || dy));
  image.style.transform = `translate(-50%, -50%) translate(${x}px, ${y}px) scale(${scale})`;
  fit.textContent = Math.round(scale * 1000) / 10 + '%';
}

function resetZoom() {
  fitted = true;
  x = y = 0;
  draw();
}
fit.onclick = resetZoom;
new ResizeObserver(draw).observe(canvas);
canvas.addEventListener('wheel', event => {
  if (!image || !event.deltaY) return;
  event.preventDefault();
  const rect = canvas.getBoundingClientRect();
  const change = event.deltaY * (event.deltaMode ? 32 : 1);
  const next = Math.min(32, Math.max(0.0001, scale * Math.exp(-Math.max(-1, Math.min(1, change / 400)))));
  const ax = event.clientX - rect.left - rect.width / 2;
  const ay = event.clientY - rect.top - rect.height / 2;
  x = ax + (x - ax) * next / scale;
  y = ay + (y - ay) * next / scale;
  fitted = false;
  scale = next;
  draw();
}, { passive: false });
canvas.onpointerdown = event => {
  if (!image || event.button || !canvas.classList.contains('movable')) return;
  dragging = { id: event.pointerId, x: event.clientX - x, y: event.clientY - y };
  canvas.setPointerCapture(event.pointerId);
};
canvas.onpointermove = event => {
  if (dragging?.id !== event.pointerId) return;
  x = event.clientX - dragging.x;
  y = event.clientY - dragging.y;
  draw();
};
canvas.onlostpointercapture = () => { dragging = null; };

function release() {
  controller?.abort();
  dragging = image = null;
  const media = canvas.firstElementChild;
  if (media) {
    media.onload = media.onerror = media.onloadedmetadata = null;
    media.removeAttribute('src');
    if (media instanceof HTMLVideoElement) media.load();
    media.remove();
  }
  if (previewURL) URL.revokeObjectURL(previewURL);
  previewURL = null;
  fit.hidden = true;
  canvas.classList.remove('movable');
}

function facts(file, device) {
  const size = file.size < 1024 ? file.size + ' B' : file.size < 1048576
    ? (file.size / 1024).toFixed(1) + ' KB' : (file.size / 1048576).toFixed(2) + ' MB';
  const rows = {
    Time: timestamp(file.taken),
    Dimensions: file.width ? `${file.width} × ${file.height}` : '',
    Size: size, Camera: file.camera, Lens: file.lens, Aperture: file.aperture,
    Shutter: file.shutter, ISO: file.iso, Coordinates: file.gps,
    Device: device.name, Path: file.path,
  };
  $('ui-facts').replaceChildren(...Object.entries(rows).flatMap(([label, value]) => {
    if (!value) return [];
    const row = document.createElement('ui-fact');
    row.setAttribute('label', label);
    row.textContent = value;
    return [row];
  }));
}

function status(text, canRetry = false, symbol = 'image') {
  $('#reason').textContent = text;
  $('#symbol').setAttribute('name', symbol);
  retry.hidden = !canRetry;
  message.hidden = false;
}

async function fallback(device, id, signal) {
  const parts = [];
  await stream(device, 'preview', { id }, signal, async connection => {
    for (let chunk; (chunk = await connection.read()) !== null;) parts.push(chunk);
  });
  signal.throwIfAborted();
  return URL.createObjectURL(new Blob(parts, { type: 'image/jpeg' }));
}

function downloadError(error) {
  if (error.code === ErrorCode.CANCELED) return;
  const text = {
    [ErrorCode.BUSY]: 'Wait for another download to finish.',
    [ErrorCode.DENIED]: 'Permission denied.',
    [ErrorCode.UNAVAILABLE]: 'This device is unavailable.',
    [ErrorCode.NOT_FOUND]: 'The file is no longer there.',
  }[error.code] || 'Cannot download.';
  nodi.notices.show({ kind: 'error', text });
}

async function display() {
  const download = $('#download');
  download.disabled = true;
  download.onclick = null;
  release();
  controller = new AbortController();
  const { signal } = controller;
  const { months, group, index, load } = session;
  const m = months[group];
  $('#prev').disabled = group === 0 && index === 0;
  $('#next').disabled = group === months.length - 1 && index === m.count - 1;
  $('#filename').textContent = '';
  $('ui-facts').replaceChildren();
  status('Loading…');
  try {
    const rows = await load(m, signal, index, true);
    signal.throwIfAborted();
    const row = rows[index];
    if (!row) return status('This item is no longer available.', true);
    const { device, id } = row;
    const file = await call(device.id, 'detail', { id }, signal);
    signal.throwIfAborted();
    download.disabled = false;
    download.onclick = () => nodi.files.download({ device: device.id, paths: [file.path] }).catch(downloadError);
    const title = $('#filename');
    title.textContent = title.title = file.path.split(/[\\/]/).pop();
    facts(file, device);
    if (file.kind === 'large') return status('This image exceeds 100 million pixels.');
    const video = file.kind === 'video';
    const media = video ? document.createElement('video') : new Image();
    const failed = async () => {
      try {
        await files(device.id, 'stat', { path: file.path }, signal);
        if (!signal.aborted) status(video ? 'This browser can’t play this video.' : 'Can’t display this image.', true, video ? 'play' : 'image');
      } catch (error) {
        if (!signal.aborted) status(explain(error), true);
      }
    };
    media.onerror = async () => {
      if (signal.aborted) return;
      if (file.kind !== 'image' || previewURL || (!file.cloud && !['avif', 'heic'].includes(file.ext))) return failed();
      try {
        const url = await fallback(device.id, id, signal);
        if (signal.aborted) return URL.revokeObjectURL(url);
        media.src = previewURL = url;
      } catch (error) {
        if (!signal.aborted) status(explain(error, 'Can’t display this image.'), true);
      }
    };
    if (video) {
      media.controls = true;
      media.playsInline = true;
      media.autoplay = true;
      media.onloadedmetadata = () => {
        message.hidden = true;
        facts({ ...file, width: media.videoWidth, height: media.videoHeight }, device);
      };
    } else {
      media.alt = title.textContent;
      media.draggable = false;
      media.onload = () => {
        fit.hidden = false;
        message.hidden = true;
        if (!file.width) facts({ ...file, width: media.naturalWidth, height: media.naturalHeight }, device);
        image = media;
        resetZoom();
      };
    }
    const url = await nodi.files.url({ device: device.id, path: file.path });
    signal.throwIfAborted();
    canvas.replaceChildren(media);
    media.src = url;
    // If browser policy blocks playback, leave the native controls available.
    if (video) media.play().catch(() => {});
  } catch (error) {
    if (!signal.aborted) status(explain(error, 'Can’t open this file.'), true);
  }
}

function step(delta) {
  if (!session || $(delta < 0 ? '#prev' : '#next').disabled) return;
  const s = session;
  s.index += delta;
  if (s.index < 0) s.index = s.months[--s.group].count - 1;
  else if (s.index >= s.months[s.group].count) {
    s.group++;
    s.index = 0;
  }
  display();
}

function close() {
  if (!session) return;
  release();
  if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
  viewer.hidden = true;
  $('#library').inert = false;
  const { months, group, index, resume } = session;
  session = null;
  resume(months[group].month, index);
}

export function show(months, group, index, load, resume) {
  session = { months, group, index, load, resume };
  viewer.hidden = false;
  $('#library').inert = true;
  nodi.window.focus($('#back'));
  display();
}

$('#back').onclick = close;
$('#prev').onclick = () => step(-1);
$('#next').onclick = () => step(1);
retry.onclick = display;
info.onclick = () => {
  details.hidden = !details.hidden;
  info.setAttribute('aria-pressed', String(!details.hidden));
};
full.onclick = async () => {
  try {
    if (document.fullscreenElement) await document.exitFullscreen();
    else await viewer.requestFullscreen();
  } catch {
    notice('Full screen isn’t available.');
  }
};
document.addEventListener('fullscreenchange', () => {
  const active = !!document.fullscreenElement;
  full.querySelector('ui-icon').setAttribute('name', active ? 'minimize-2' : 'maximize-2');
  full.title = active ? 'Exit full screen' : 'Full screen';
  full.setAttribute('aria-label', full.title);
});
document.addEventListener('keydown', event => {
  if (!session || event.altKey || event.ctrlKey || event.metaKey) return;
  if (event.key === 'Escape') close();
  else if (event.key === 'ArrowLeft') step(-1);
  else if (event.key === 'ArrowRight') step(1);
  else return;
  event.preventDefault();
});
