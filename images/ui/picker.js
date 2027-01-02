import { call, describe, displayName, listFolder, parent } from './files.js';

export function createPicker(nodi, onView, onCancel) {
  const picker = document.querySelector('#picker');
  const device = document.querySelector('#device');
  const up = document.querySelector('#up');
  const location = document.querySelector('#location');
  const list = picker.querySelector('ui-list');
  const empty = picker.querySelector('ui-empty');
  const message = document.querySelector('#folder-message');
  const retry = document.querySelector('#retry-folder');
  const reload = document.querySelector('#reload');
  const count = document.querySelector('#count');
  const view = document.querySelector('#view');
  const cancel = document.querySelector('#cancel');
  let devices = [];
  let path = null;
  let images = [];
  let request;

  function syncDevices(next, preferred = device.value) {
    devices = next;
    const options = devices.map(d => new Option(d.name + (d.self ? ' (This device)' : d.online ? '' : ' (Offline)'), d.id));
    if (preferred && !devices.some(d => d.id === preferred)) {
      options.unshift(new Option('Device unavailable', preferred));
    }
    device.replaceChildren(...options);
    device.value = preferred || devices.find(d => d.self)?.id || devices[0]?.id || '';
    device.disabled = !options.length;
  }

  function folder(name, destination, icon) {
    const row = document.createElement('ui-list-item');
    row.interactive = true;
    row.title = displayName(destination);
    row.textContent = name;
    const symbol = document.createElement('ui-icon');
    symbol.name = icon;
    symbol.slot = 'icon';
    row.append(symbol);
    row.onclick = () => browse(destination);
    return row;
  }

  function status(text, again = false) {
    message.textContent = text;
    retry.hidden = !again;
    empty.hidden = !text;
  }

  function deviceStatus(text, tryAgain) {
    reload.disabled = !tryAgain;
    retry.onclick = reload.onclick = tryAgain ?? null;
    status(text, Boolean(tryAgain));
  }

  async function browse(nextPath) {
    request?.abort();
    request = new AbortController();
    const { signal } = request;
    const id = device.value;
    path = nextPath;
    up.disabled = !path;
    location.textContent = location.title = path ? displayName(path) : 'Choose a folder';
    list.replaceChildren();
    document.querySelector('#folders').scrollTop = 0;
    images = [];
    view.disabled = true;
    count.textContent = '';
    status('Loading folders…');
    if (!id) return status('No devices available.', true);
    const selected = devices.find(d => d.id === id);
    if (!selected) return status('Device unavailable.', true);
    if (!selected.online) return status('This device is offline.', true);

    try {
      const rows = document.createDocumentFragment();
      if (!path) {
        const { home, roots } = await call(nodi, id, 'roots', {}, signal);
        if (signal.aborted) return;
        if (typeof home === 'string' && home) rows.append(folder('Home', home, 'house'));
        for (const root of roots) {
          if (typeof root === 'string') rows.append(folder(displayName(root), root, 'hard-drive'));
        }
      } else {
        const result = await listFolder(nodi, id, path, signal);
        if (signal.aborted) return;
        for (const item of result.folders) rows.append(folder(item.name, item.path, 'folder'));
        images = result.images;
        view.disabled = !images.length;
        count.textContent = images.length === 1 ? '1 image' : `${images.length} images`;
      }
      list.append(rows);
      status(list.childElementCount ? '' : images.length ? 'No subfolders' : 'No images or folders here.');
    } catch (error) {
      if (!signal.aborted) status(describe(error, devices.find(d => d.id === id), 'Folder'), true);
    }
  }

  function open(devices, current) {
    picker.hidden = false;
    reload.disabled = false;
    retry.onclick = reload.onclick = () => browse(path);
    cancel.hidden = !current;
    syncDevices(devices, current?.device);
    browse(current?.path ? parent(current.path) : null);
  }

  function close() {
    request?.abort();
    picker.hidden = true;
    list.replaceChildren();
    images = [];
  }

  device.onchange = () => browse(null);
  up.onclick = () => browse(parent(path));
  view.onclick = () => onView(images);
  cancel.onclick = onCancel;

  return { open, close, syncDevices, deviceStatus };
}
