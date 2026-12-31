import { connect, ErrorCode } from '/sdk/nodi.js';
import { byName, bytes, displayName, imageURL, isImage, describe, listFolder, parent, readSize, selection } from './files.js';
import { createPicker } from './picker.js';
import { createStrip } from './strip.js';
import { createViewport } from './viewport.js';

const nodi = await connect();
const app = document.querySelector('#app');
const download = document.querySelector('#download');
const viewer = document.querySelector('#viewer');
const previous = document.querySelector('#previous');
const next = document.querySelector('#next');
const retry = document.querySelector('#retry');
const fullscreen = document.querySelector('#fullscreen');
const viewport = createViewport();
const strip = createStrip(nodi, index => {
  if (index !== current) select(index);
});
const picker = createPicker(nodi, openImages, () => {
  showViewer();
  title(files[current].name);
});

let devices = [];
let files = [];
let current = 0;
let imageRequest;
let folderRequest;
let expandSelection = false;
let folderNotice;
let fullscreenNotice;

nodi.notices.attach(app, () => nodi.window.focus(app));

function title(name) {
  const text = name.slice(0, 200).replace(/[\uD800-\uDBFF]$/, '');
  document.title = text;
  nodi.window.setTitle(text).catch(() => {});
}

function message(text, canRetry = false) {
  document.querySelector('#message').hidden = !text;
  document.querySelector('#reason').textContent = text;
  retry.hidden = !canRetry;
}

function updateNavigation() {
  previous.hidden = next.hidden = files.length < 2;
  previous.disabled = current === 0;
  next.disabled = current === files.length - 1;
  document.querySelector('#position').textContent = `${current + 1} of ${files.length}`;
  document.querySelector('#size').textContent = bytes(files[current].size);
  strip.update(files, current);
}

function showViewer() {
  picker.close();
  viewer.hidden = false;
}

function openImages(images, expand = false) {
  folderRequest?.abort();
  folderNotice?.close();
  expandSelection = expand;
  files = images;
  showViewer();
  select(0);
}

// Expand a single selection without interrupting its download or resetting its zoom.
async function findNeighbors(file) {
  folderRequest?.abort();
  folderRequest = new AbortController();
  const { signal } = folderRequest;
  folderNotice?.close();
  try {
    const { images } = await listFolder(nodi, file.device, parent(file.path), signal);
    if (signal.aborted) return;
    const match = images.findIndex(item => item.path === file.path);
    if (match >= 0) {
      file.size ??= images[match].size;
      images[match] = file;
    } else {
      // Keep a missing selection navigable, even if it disappeared before the listing.
      images.push(file);
      images.sort(byName);
    }
    files = images;
    current = images.indexOf(file);
    updateNavigation();
  } catch (error) {
    if (signal.aborted) return;
    folderNotice = nodi.notices.show({
      kind: 'error',
      text: describe(error, devices.find(d => d.id === file.device), 'Folder'),
      actions: [{ label: 'Try again', run: () => findNeighbors(file) }],
    });
  }
}

async function select(index) {
  if (index < 0 || index >= files.length) return;
  imageRequest?.abort();
  imageRequest = new AbortController();
  const { signal } = imageRequest;
  current = index;
  const file = files[index];
  const image = new Image();
  image.alt = file.name;
  download.hidden = !file.path;
  nodi.window.setSession(file.local ? { dropped: file.name } : null).catch(() => {});
  image.fetchPriority = 'high';
  const dimensions = document.querySelector('#dimensions');
  const filename = document.querySelector('#filename');
  filename.textContent = filename.title = file.name;
  dimensions.textContent = '';
  title(file.name);
  viewport.show(null);
  message('Loading image…');

  function fail(error) {
    if (signal.aborted) return;
    message(describe(error, devices.find(d => d.id === file.device), 'Image'), true);
  }

  image.onload = async () => {
    if (signal.aborted) return;
    if (!image.naturalWidth || !image.naturalHeight) {
      message('This image has no visible area.');
      return;
    }
    message('');
    viewport.show(image);
    dimensions.textContent = `${image.naturalWidth} × ${image.naturalHeight}`;
    if (file.size == null) {
      try {
        await readSize(nodi, file, signal);
        if (!signal.aborted) document.querySelector('#size').textContent = bytes(file.size);
      } catch {
        // Keep a readable image on screen even if its metadata is unavailable.
      }
    }
  };

  image.onerror = async () => {
    if (file.local && !signal.aborted) return message('This image is damaged or unsupported.', true);
    if (signal.aborted) return;
    try {
      // An image element does not report whether the device or the decoder failed.
      await readSize(nodi, file, signal);
      if (signal.aborted) return;
      document.querySelector('#size').textContent = bytes(file.size);
      message('This image is damaged or unsupported.', true);
    } catch (error) {
      fail(error);
    }
  };

  signal.addEventListener('abort', () => image.removeAttribute('src'), { once: true });
  try {
    const url = imageURL(nodi, file, signal);
    updateNavigation();
    const src = await url;
    if (signal.aborted) return;
    image.src = src;
    if (expandSelection) {
      expandSelection = false;
      findNeighbors(file);
    }
  } catch (error) {
    fail(error);
  }
}

previous.onclick = () => select(current - 1);
next.onclick = () => select(current + 1);
retry.onclick = () => select(current);
document.querySelector('#browse').onclick = () => {
  viewer.hidden = true;
  picker.open(devices, files[current]);
  title('Images');
};

document.addEventListener('keydown', event => {
  if (viewer.hidden || event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey) return;
  switch (event.key) {
    case 'ArrowLeft': select(current - 1); break;
    case 'ArrowRight': select(current + 1); break;
    case '+':
    case '=': viewport.zoom(1.25); break;
    case '-': viewport.zoom(0.8); break;
    default: return;
  }
  event.preventDefault();
});

fullscreen.onclick = async () => {
  fullscreenNotice?.close();
  try {
    if (document.fullscreenElement) await document.exitFullscreen();
    else await document.documentElement.requestFullscreen();
  } catch {
    fullscreenNotice = nodi.notices.show({ kind: 'error', text: 'Full screen is unavailable.' });
  }
};

document.addEventListener('fullscreenchange', () => {
  const active = Boolean(document.fullscreenElement);
  fullscreen.title = active ? 'Exit full screen' : 'Full screen';
  fullscreen.setAttribute('aria-label', fullscreen.title);
  fullscreen.querySelector('ui-icon').name = active ? 'minimize-2' : 'maximize-2';
});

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

download.onclick = () => {
  const { device, path } = files[current];
  nodi.files.download({ device, paths: [path] }).catch(downloadError);
};

function missing(name = '') {
  if (files.length) return;
  showViewer();
  download.hidden = previous.hidden = next.hidden = true;
  strip.update([], 0);
  document.querySelector('#filename').textContent = name;
  title(name || 'Images');
  message('Drop the file here again');
}

async function openDrop(id) {
  const images = [];
  let skipped = false;
  try {
    for await (const { file } of nodi.files.dropped(id)) {
      if (!file || !isImage(file.name)) skipped = true;
      else images.push({ local: file, name: displayName(file.name), size: file.size });
    }
  } catch (error) {
    if (error.code === ErrorCode.NOT_FOUND) return missing();
    skipped = true;
  }
  if (images.length) openImages(images);
  else if (!files.length) picker.open(devices);
  if (skipped || !images.length) nodi.notices.show({ kind: 'error', text: 'Couldn’t open some images.' });
}

nodi.drag.target(app, {
  accepts: ['browser-files'],
  onOver: () => ({ copy: 'Open images' }),
  onDrop: ({ value }) => openDrop(value.files),
});
window.addEventListener('pagehide', () => {
  imageRequest?.abort();
  strip.update([], 0);
});

async function start() {
  const saved = await nodi.window.getSession().catch(() => null);
  const id = nodi.window.params?.open?.[0]?.dropped;
  picker.deviceStatus('Loading devices…');
  try {
    devices = await nodi.devices.list();
  } catch (error) {
    if (saved?.dropped) return missing(saved.dropped);
    if (id) return openDrop(id);
    picker.deviceStatus(describe(error, null, 'Device list'), start);
    return;
  }
  nodi.devices.subscribe(updated => {
    devices = updated;
    if (viewer.hidden) picker.syncDevices(devices);
  });
  if (files.length) return;
  if (saved?.dropped) return missing(saved.dropped);
  if (id) return openDrop(id);
  const opened = selection(nodi.window.params, devices);
  if (opened.length) openImages(opened, opened.length === 1);
  else picker.open(devices);
}

start();
await nodi.ready();
