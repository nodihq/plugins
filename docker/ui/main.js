import { connect, ErrorCode } from '/sdk/nodi.js';
import { accessOff } from '../backend/shell.js';
import { createDetail } from './detail.js';
import { confirmRemoval, render, showMessage } from './list.js';

const nodi = await connect();
const byId = id => document.getElementById(id);
const picker = byId('device');
const search = byId('search');
const detail = createDetail(nodi, describe, refresh);
const offline = 'This device is offline.';
let device;
let devices = [];
let images = false;
let rows;
let stats;
let pending;
let timer;
let blocked = false;
let changing = false;
let statsNotice;

function describe(error) {
  switch (error.code) {
    case ErrorCode.LOGIN_REQUIRED:
    case ErrorCode.CANCELED: return 'Log in as an administrator to use Docker.';
    case ErrorCode.DENIED: return 'You don’t have permission to use Docker on this device.';
    case ErrorCode.SYSTEM_ACCESS_OFF: return accessOff;
    case ErrorCode.UNAVAILABLE: return device?.online ? 'Can’t reach this device. Check your connection.' : offline;
    case ErrorCode.NOT_FOUND: return 'Docker isn’t installed on this device.';
    case ErrorCode.TIMEOUT: return 'Docker took too long to respond.';
    default: return 'Couldn’t complete the Docker request.';
  }
}

function draw() {
  if (rows) render(rows, images, stats, changing);
}

function cancelRead() {
  pending?.abort();
  pending = null;
}

function reset() {
  cancelRead();
  statsNotice?.close();
  statsNotice = null;
  blocked = false;
  rows = stats = null;
  showMessage('Loading…');
}

function refresh() {
  cancelRead();
  blocked = false;
  if (!device?.online) loadDevices();
  else poll();
}

async function poll() {
  if (!nodi.window.visible || pending || blocked || !device) return;
  if (!device.online) {
    showMessage(offline, true);
    return;
  }
  const request = pending = new AbortController();
  const options = { prompt: false, signal: request.signal };
  const input = { device: device.id };
  let sampling = false;
  try {
    const result = await nodi.call(images ? 'images' : 'containers', input, options);
    if (request.signal.aborted) return;
    if (result.error) {
      rows = stats = null;
      showMessage(result.error, true);
      return;
    }
    rows = result.rows;
    draw();
    if (images || !rows.some(row => row.state === 'running')) {
      statsNotice?.close();
      statsNotice = null;
      stats = null;
      return;
    }
    sampling = true;
    const sample = await nodi.call('stats', input, options);
    if (request.signal.aborted) return;
    if (sample.error) {
      statsFailed(sample.error);
      return;
    }
    statsNotice?.close();
    statsNotice = null;
    stats = new Map(sample.rows.map(row => [row.id, row]));
    draw();
  } catch (error) {
    if (request.signal.aborted) return;
    blocked = error.code === ErrorCode.LOGIN_REQUIRED;
    if (sampling) statsFailed(describe(error));
    else {
      rows = stats = null;
      showMessage(describe(error), true);
    }
  } finally {
    if (request === pending) pending = null;
  }
}

function statsFailed(message) {
  stats = new Map();
  draw();
  if (!statsNotice) {
    statsNotice = nodi.notices.show({
      kind: 'error', text: 'CPU and memory unavailable.', detail: message,
      actions: [{ label: 'Try again', run: refresh }],
    });
  }
}

function visibility(visible) {
  clearInterval(timer);
  if (visible) {
    poll();
    timer = setInterval(poll, 5000);
  } else {
    cancelRead();
  }
  detail.visibility(visible);
}

function select(id) {
  const previous = device;
  device = devices.find(entry => entry.id === id);
  picker.value = id;
  nodi.window.setTitle('Docker', { device: device?.name || '' }).catch(() => {});
  if (previous?.id === id && previous.online === device?.online && device.online) return;
  reset();
  if (device) poll();
  else showMessage(offline, true);
}

function updateDevices(next) {
  devices = next;
  if (device && !devices.some(entry => entry.id === device.id)) {
    devices = [...devices, { ...device, online: false }];
  }
  picker.replaceChildren(...devices.map(entry =>
    new Option(entry.name + (entry.self ? ' (This device)' : entry.online ? '' : ' (Offline)'), entry.id)));
  const id = device?.id ?? devices.find(entry => entry.self)?.id ?? devices[0]?.id;
  if (id) select(id);
  else {
    reset();
    showMessage('No devices available.', true);
  }
}

async function loadDevices() {
  try {
    updateDevices(await nodi.devices.list());
  } catch {
    showMessage('Couldn’t load devices. Check your connection.', true);
  }
}

async function change(operation, input) {
  if (changing || device?.id !== input.device) return;
  changing = true;
  picker.disabled = true;
  draw();
  const progress = nodi.notices.show({
    kind: 'progress', text: operation === 'container' ? 'Updating container…' : 'Removing images…',
  });
  const action = { start: 'Start', stop: 'Stop', restart: 'Restart', rm: 'Remove' }[input.action];
  const target = operation === 'container'
    ? action + ' ' + (rows?.find(row => row.id === input.id)?.name || input.id.slice(0, 12))
    : 'Remove images';
  const context = device.name + ' · ' + target;
  let issue;
  try {
    const result = await nodi.call(operation, input, { timeout: 120000 });
    issue = result.error;
  } catch (error) {
    issue = describe(error);
  } finally {
    progress.close();
    changing = false;
    picker.disabled = false;
    draw();
    refresh();
  }
  if (issue) {
    const again = () => {
      notice.close();
      if (device?.id !== input.device || !rows) return refresh();
      if (operation === 'container') {
        const row = rows.find(entry => entry.id === input.id);
        if (images || !row) return refresh();
        if (input.action === 'rm') confirmRemoval(device.name, [row], false, () => change(operation, input));
        else change(operation, input);
      } else {
        const ids = new Set(input.images.map(image => image.id));
        const selected = rows.filter(row => ids.has(row.id) && !row.used);
        if (images && selected.length) removeImages(selected);
        else refresh();
      }
    };
    const notice = nodi.notices.show({
      kind: 'error', text: issue,
      detail: context,
      actions: [{ label: 'Try again', run: again }],
    });
  }
}

function removeImages(selected) {
  const input = { device: device.id, images: selected.map(({ id, tags }) => ({ id, tags })) };
  confirmRemoval(device.name, selected, true, () => change('remove-images', input));
}

byId('list').addEventListener('click', event => {
  const control = event.target.closest('ui-menu-item, ui-button');
  if (!control || control.disabled) return;
  const id = control.closest('article').dataset.key;
  const row = rows?.find(entry => entry.id === id);
  if (!row) return;
  const action = control.dataset.action || control.value;
  if (images) {
    if (action === 'remove' && !row.used) removeImages([row]);
    return;
  }
  if (action === 'logs' || action === 'run') {
    detail.open(device.id, row, action === 'logs');
    return;
  }
  const input = { device: device.id, id, action };
  if (action === 'rm') {
    confirmRemoval(device.name, [row], false, () => change('container', input));
  } else {
    change('container', input);
  }
});

byId('unused').addEventListener('click', () => {
  const unused = rows?.filter(row => !row.used);
  if (images && unused?.length) removeImages(unused);
});
byId('tabs').addEventListener('change', event => {
  images = event.currentTarget.value === 'images';
  search.value = '';
  search.placeholder = images ? 'Search images' : 'Search containers';
  reset();
  poll();
});
picker.addEventListener('change', () => select(picker.value));
search.addEventListener('input', draw);
byId('refresh').addEventListener('click', refresh);
byId('retry').addEventListener('click', refresh);

nodi.window.subscribe(visibility);
nodi.devices.subscribe(updateDevices);
await nodi.ready();
visibility(nodi.window.visible);
await loadDevices();
