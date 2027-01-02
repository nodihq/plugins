import { ErrorCode } from '/sdk/nodi.js';
import { $, nodi, pages, stream, explain, notice, icon } from './api.js';

const PhotosError = Object.freeze({
  CACHE: 'CACHE',
});
import { gallery } from './grid.js';
import { settings } from './settings.js';
import { show } from './viewer.js';

const deviceSelect = $('#device'), folderSelect = $('#folder');
const scanButton = $('#scan'), status = $('#status');
let devices = [];
let loading = true, total = 0, stopped = false;
let refreshController, connectError, loginNotice;
const grid = gallery((...args) => {
  grid.pause();
  show(...args, grid.resume);
}, report);

const quiet = code => [ErrorCode.SYSTEM_ACCESS_OFF, ErrorCode.NOT_FOUND, ErrorCode.UNAVAILABLE, ErrorCode.TIMEOUT].includes(code);

function report(device, error, explicit = deviceSelect.value === device.id) {
  if (device.warning || !devices.includes(device) || (!explicit && quiet(error.code))) return;
  const login = [ErrorCode.DENIED, ErrorCode.CANCELED].includes(error.code);
  const reason = !device.online ? 'Offline.' : error.code === ErrorCode.NOT_FOUND
    ? 'Photos is unavailable on this system.' : explain(error);
  if (login) {
    loginNotice ??= notice('Sign in as admin to load remote photos.', () => {
      const retry = devices.filter(d => d.warning === loginNotice);
      loginNotice.close();
      for (const d of retry) startDevice(d, true, false);
    }, () => {
      for (const d of devices) if (d.warning === loginNotice) d.warning = null;
      loginNotice = null;
    }, 'Admin login');
    device.warning = loginNotice;
    return;
  }
  device.warning = notice(device.name + ' · ' + reason, () => {
    device.warning?.close();
    if (!device.online) discover();
    else startDevice(device, true);
  }, () => { device.warning = null; });
}

function selections() {
  const id = deviceSelect.value;
  deviceSelect.replaceChildren(new Option('All devices', ''), ...devices.map(d => {
    const opt = new Option(d.name + (d.self ? ' (This device)' : d.online ? '' : ' (Offline)'), d.id);
    opt.disabled = !d.online;
    return opt;
  }));
  deviceSelect.value = devices.some(d => d.id === id) ? id : '';
  const previous = folderSelect.value;
  const options = [new Option('All folders', '')];
  for (const d of devices) {
    if (!d.available || deviceSelect.value && deviceSelect.value !== d.id) continue;
    const group = document.createElement('optgroup');
    group.label = d.name;
    for (const folder of d.folders) group.append(new Option(folder.path, folder.id));
    if (group.children.length) options.push(group);
  }
  folderSelect.replaceChildren(...options);
  folderSelect.value = [...folderSelect.options].some(o => o.value === previous) ? previous : '';
  folderSelect.disabled = options.length === 1;
}

function update() {
  const active = devices.filter(d => d.scan);
  const busy = active.length > 0;
  const configured = devices.some(d => d.available && d.folders.length);
  const checked = devices.reduce((n, d) => n + (d.progress?.done || 0), 0);
  const skipped = devices.reduce((n, d) => n + (d.progress?.unreadable || 0), 0);
  const placeholders = devices.reduce((n, d) => n + (d.progress?.bad || 0), 0);
  $('#progress').hidden = !busy;
  scanButton.disabled = busy ? active.every(d => d.scan.stopping) : !configured;
  if (scanButton.dataset.mode !== String(busy)) {
    scanButton.dataset.mode = String(busy);
    scanButton.replaceChildren(icon(busy ? 'square' : 'refresh-cw'), busy ? 'Stop' : 'Scan now');
  }
  const parts = [];
  if (busy) parts.push(`Scanning · ${checked.toLocaleString()} checked`);
  else if (stopped) parts.push('Scan stopped');
  if (placeholders) parts.push(`${placeholders.toLocaleString()} without previews`);
  if (skipped) parts.push(`${skipped.toLocaleString()} skipped`);
  status.textContent = status.title = parts.join(' · ');
  $('#count').textContent = total.toLocaleString() + (total === 1 ? ' item' : ' items');
  $('#empty').hidden = total > 0;
  $('#empty-text').textContent = loading ? 'Loading photos…' : busy ? 'Looking for photos…'
    : !devices.some(d => d.available) ? 'No devices available.'
    : configured ? 'No photos in this view.' : 'Choose a folder to see your photos here.';
  $('#start').hidden = configured || busy || loading || !devices.some(d => d.available);
  $('#settings').disabled = !devices.length;
}

async function refresh(reset = false, prompt = false) {
  refreshController?.abort();
  refreshController = new AbortController();
  const { signal } = refreshController;
  const folder = folderSelect.value;
  const selected = devices.filter(d => d.available && (!deviceSelect.value || deviceSelect.value === d.id)
    && (!folder || d.folders.some(f => f.id === folder)));
  const sources = await Promise.all(selected.map(async device => {
    try {
      if (!device.counts.has(folder)) {
        const months = await pages(device.id, 'months', { folder }, 'months', signal, prompt);
        signal.throwIfAborted();
        device.counts.set(folder, months);
      }
      return { device, folder, months: device.counts.get(folder) };
    } catch (error) {
      if (!signal.aborted) report(device, error);
      return null;
    }
  }));
  if (signal.aborted) return;
  total = grid.set(sources.filter(Boolean), reset);
  update();
}

async function scan(device, explicit = deviceSelect.value === device.id) {
  if (!device.available || !device.folders.length || device.scan) return;
  const task = device.scan = { controller: new AbortController() };
  const { signal } = task.controller;
  device.progress = null;
  device.scanWarning?.close();
  update();
  try {
    await stream(device.id, 'scan', {}, signal, async connection => {
      task.connection = connection;
      if (task.stopping) await connection.write(Uint8Array.of(1));
      const decoder = new TextDecoder();
      let buffer = '';
      for (let data; (data = await connection.read()) !== null;) {
        buffer += decoder.decode(data, { stream: true });
        const lines = buffer.split('\n');
        buffer = lines.pop();
        for (const line of lines) {
          const updated = device.progress?.updated || 0;
          device.progress = JSON.parse(line);
          if (device.progress.updated > updated) {
            device.counts.clear();
            refresh();
          }
          update();
        }
      }
    });
    const issue = device.progress?.issue;
    // A scan issue describes a configured folder, not the availability of Photos.
    if (issue && !signal.aborted) {
      const reason = issue === PhotosError.CACHE ? 'Couldn’t save the photo cache.' : explain({ code: issue });
      device.scanWarning = notice(device.name + ' · ' + reason, () => scan(device, true));
    }
  } catch (err) {
    if (!signal.aborted && !task.stopping) report(device, err, explicit);
  } finally {
    if (device.scan === task) {
      device.scan = null;
      update();
    }
  }
}

function cancel(device) {
  device.scan?.controller.abort();
  device.scan = null;
  device.progress = null;
  device.counts.clear();
  device.init?.abort();
  if (device.warning && device.warning === loginNotice) {
    device.warning = null;
    if (!devices.some(d => d.warning === loginNotice)) loginNotice.close();
  } else device.warning?.close();
  device.scanWarning?.close();
}

async function startDevice(device, prompt = false, explicit = prompt) {
  cancel(device);
  if (!device.online) {
    report(device, { code: ErrorCode.UNAVAILABLE }, explicit);
    return;
  }
  device.init = new AbortController();
  const { signal } = device.init;
  try {
    const folders = await pages(device.id, 'folders', {}, 'folders', signal, prompt);
    const months = folders.length ? await pages(device.id, 'months', { folder: '' }, 'months', signal, prompt) : [];
    if (signal.aborted) return;
    device.available = true;
    device.folders = folders;
    device.counts.set('', months);
    selections();
    await refresh(false, prompt);
    if (!signal.aborted) scan(device, explicit);
  } catch (error) {
    if (signal.aborted) return;
    device.available = false;
    report(device, error, explicit);
    selections();
    refresh();
    return error;
  }
}

async function discover(list) {
  try {
    list ??= await nodi.devices.list();
    connectError?.close();
    connectError = null;
  } catch (err) {
    connectError ??= notice(explain(err, 'Can’t connect to Nodi.'), () => {
      connectError.close();
      discover();
    }, () => { connectError = null; });
    return;
  }
  const fresh = [];
  const next = list.map(({ id, name, online, self }) => {
    const known = devices.find(d => d.id === id);
    online = online || self;
    if (known && known.online === online) {
      known.name = name;
      return known;
    }
    const device = { id, self, online, name, available: false, counts: new Map(), folders: [] };
    fresh.push(device);
    return device;
  });
  const removed = devices.filter(d => !next.includes(d));
  for (const device of removed) cancel(device);
  devices = next;
  selections();
  if (removed.length) refresh();
  update();
  await Promise.all(fresh.map(device => startDevice(device)));
  loading = false;
  update();
}

const configure = settings(() => devices, startDevice, device => {
  cancel(device);
  selections();
  stopped = false;
  refresh();
  scan(device, true);
});
$('#settings').onclick = $('#start').onclick = configure;
deviceSelect.addEventListener('change', () => {
  selections();
  const device = devices.find(d => d.id === deviceSelect.value);
  if (device && !device.available) startDevice(device, true);
  refresh(true, true);
});
folderSelect.addEventListener('change', () => refresh(true, true));
scanButton.onclick = () => {
  const active = devices.filter(d => d.scan);
  stopped = active.length > 0;
  if (!stopped) {
    for (const device of devices) scan(device);
    return;
  }
  for (const device of active) {
    const task = device.scan;
    task.stopping = true;
    task.connection?.write(Uint8Array.of(1)).catch(() => task.controller.abort());
  }
  update();
};

nodi.notices.attach($('#content'), () => nodi.window.focus($('#scroll')));
selections();
update();
await nodi.ready();
nodi.devices.subscribe(discover);
discover();
