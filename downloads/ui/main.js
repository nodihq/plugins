import { connect, ErrorCode } from '/sdk/nodi.js';
import { createDownloads } from './new.js';

const DownloadsError = Object.freeze({
  UNSUPPORTED: 'UNSUPPORTED',
});

const nodi = await connect();
const $ = id => document.getElementById(id);
const devices = new Map();
const rows = new Map();
const labels = {
  active: 'Downloading', saving: 'Saving', queued: 'Queued', retrying: 'Reconnecting',
  paused: 'Paused', completed: 'Completed', failed: 'Failed',
};
const plugin = 'plugin.nodihq.downloads';
const needsLogin = d => [ErrorCode.DENIED, ErrorCode.CANCELED].includes(d.error?.code);
const request = (device, operation, input) => ({ device, operation, input, capability: plugin, version: 1 });
const call = (device, operation, input, options) => nodi.devices.call({ ...request(device, operation, input), ...options });
const open = (device, operation, input, signal) => nodi.devices.open({ ...request(device, operation, input), signal });

function message(error) {
  return ({
    [ErrorCode.DENIED]: 'Admin login required.',
    [ErrorCode.LOGIN_REQUIRED]: error?.message || 'Admin login required.',
    [ErrorCode.CANCELED]: 'The request was canceled.',
    [ErrorCode.SYSTEM_ACCESS_OFF]: error?.source ? 'System access is off on the device holding the file.' :
      'Turn on system access on this device.',
    [ErrorCode.UNAVAILABLE]: 'The device is offline or unreachable.',
    [DownloadsError.UNSUPPORTED]: 'Downloads isn’t supported on this system.',
    [ErrorCode.NOT_FOUND]: 'The file or folder is no longer available.',
    [ErrorCode.INVALID_INPUT]: 'Check the links, files and destination folder.',
    [ErrorCode.TIMEOUT]: 'The connection timed out.',
    [ErrorCode.TOO_LARGE]: 'There is too much data for this request.',
    [ErrorCode.BUSY]: 'The device is busy.',
  })[error?.code] || 'Could not complete the request.';
}

function banner(dialog, text = '', retry) {
  const box = dialog.querySelector('ui-banner');
  box.hidden = !text;
  box.textContent = text;
  if (retry) {
    const button = document.createElement('ui-button');
    button.slot = 'actions';
    button.size = 'small';
    button.textContent = text === 'Admin login required.' ? 'Admin login' : 'Try again';
    button.onclick = retry;
    box.append(button);
  }
  if (text) requestAnimationFrame(() => box.scrollIntoView({ block: 'nearest' }));
}

function bytes(n) {
  const units = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'];
  let i = 0;
  while (n >= 1000 && i < units.length - 1) { n /= 1000; i++; }
  return n.toFixed(i && n < 100 ? 1 : 0) + ' ' + units[i];
}

function remaining(n) {
  if (n < 60) return Math.ceil(n) + 's';
  if (n < 3600) return Math.ceil(n / 60) + 'm';
  return Math.floor(n / 3600) + 'h ' + Math.floor(n / 60 % 60) + 'm';
}

function options(select, selected, all = false) {
  const list = [...devices.values()].map(d => new Option(d.name + (d.self ? ' (This device)' : d.online ? '' : ' (Offline)'), d.id));
  if (all) list.unshift(new Option('All devices', ''));
  select.replaceChildren(...list);
  select.value = devices.has(selected) ? selected : all ? '' :
    [...devices.values()].find(d => d.online)?.id || list[0]?.value || '';
}

function errorNotice(error, retry) {
  const notice = nodi.notices.show({
    kind: 'error', text: message(error),
    actions: [{ label: 'Try again', run: () => { notice.close(); retry(); } }],
  });
}

async function change(device, id, action) {
  try { await call(device, 'change', { id, action }); }
  catch (error) { errorNotice(error, () => change(device, id, action)); }
}

function remove(device, job) {
  const dialog = $('remove');
  $('filename').textContent = job.name + ' · ' + device.name;
  $('erase').checked = false;
  banner(dialog);
  $('delete').onclick = async () => {
    $('delete').disabled = true;
    try {
      await call(device.id, 'change', { action: 'delete', id: job.id, files: $('erase').checked });
      dialog.close();
    } catch (error) { banner(dialog, message(error)); }
    finally { $('delete').disabled = false; }
  };
  dialog.showModal();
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

function updateRow(row, d, job) {
  const { id, name, done, total, state, speed } = job;
  const find = selector => row.querySelector(selector);
  const title = find('strong');
  title.textContent = title.title = name;
  find('.device').textContent = d.name;
  const progress = find('ui-progress');
  const fraction = state === 'completed' ? 1 : total > 0 ? Math.min(1, done / total) : 0;
  const percent = Math.floor(fraction * 100);
  if (total <= 0 && state === 'active') progress.removeAttribute('value');
  else progress.value = percent;
  progress.setAttribute('aria-label', name);
  find('.size').textContent = total > 0 && state !== 'completed' ?
    percent + '% · ' + bytes(done) + ' of ' + bytes(total) : bytes(done);
  find('.state').textContent = labels[state];
  find('.speed').textContent = state === 'active' ? bytes(speed) + '/s' +
    (speed > 0 && total > done ? ' · ' + remaining((total - done) / speed) + ' left' : '') : '';
  find('.problem').textContent = job.problem || '';
  const download = find('.download');
  download.hidden = state !== 'completed' || !job.path;
  download.onclick = () => nodi.files.download({ device: d.id, paths: [job.path] }).catch(downloadError);
  find('.delete').onclick = () => remove(d, job);
  if (state === row.dataset.state) return;
  row.dataset.state = state;
  const toggle = find('.toggle');
  toggle.hidden = state === 'completed';
  const [action, icon, label] = state === 'failed' ? ['retry', 'refresh-cw', 'Try again'] :
    state === 'paused' ? ['resume', 'play', 'Resume'] : ['pause', 'pause', 'Pause'];
  toggle.title = label;
  toggle.setAttribute('aria-label', label);
  const glyph = document.createElement('ui-icon');
  glyph.setAttribute('name', icon);
  toggle.replaceChildren(glyph);
  toggle.onclick = () => change(d.id, id, action);
}

function render() {
  const show = $('filter').value;
  const tab = $('tabs').value;
  const keep = new Set();
  let speed = 0;
  let loading = false;
  for (const d of devices.values()) {
    if (show && d.id !== show) continue;
    if (!d.data?.jobs && !d.error) loading = true;
    for (const job of d.data?.jobs || []) {
      if (tab === 'completed' && job.state !== 'completed') continue;
      if (tab === 'active' && !['active', 'saving', 'queued', 'retrying'].includes(job.state)) continue;
      const key = d.id + '/' + job.id;
      keep.add(key);
      let row = rows.get(key);
      if (!row) {
        row = $('row').content.firstElementChild.cloneNode(true);
        rows.set(key, row);
        $('jobs').append(row);
      }
      updateRow(row, d, job);
      speed += job.speed;
    }
  }
  for (const [key, row] of rows) {
    if (!keep.has(key)) { row.remove(); rows.delete(key); }
  }
  $('empty').hidden = keep.size > 0;
  $('message').textContent = loading ? 'Connecting…' : tab === 'all' ? 'No downloads yet' : 'No ' + tab + ' downloads';
  $('count').textContent = keep.size + (keep.size === 1 ? ' download' : ' downloads');
  $('rate').textContent = speed ? bytes(speed) + '/s' : '';
  const offline = [];
  let loginShown = false;
  for (const d of devices.values()) {
    d.banner.hidden = !d.error || Boolean(show && d.id !== show);
    if (d.banner.hidden) continue;
    if (!show && [ErrorCode.SYSTEM_ACCESS_OFF, DownloadsError.UNSUPPORTED, ErrorCode.UNAVAILABLE, ErrorCode.TIMEOUT].includes(d.error.code)) {
      if ([ErrorCode.UNAVAILABLE, ErrorCode.TIMEOUT].includes(d.error.code)) offline.push(d.name);
      d.banner.hidden = true;
      continue;
    }
    if (needsLogin(d)) {
      d.banner.hidden = loginShown;
      loginShown = true;
      d.banner.firstChild.textContent = show ? d.name + ' · Admin login required.' : 'Sign in as admin to load remote queues.';
    }
  }
  const line = $('offline');
  line.hidden = !offline.length;
  line.textContent = line.title = offline.length ? 'Offline: ' + offline.join(', ') + '.' : '';
}

function disconnect(d, error) {
  d.controller?.abort();
  d.controller = null;
  d.stream?.close();
  d.stream = null;
  d.error = error;
  d.data = null;
  if (!error) return;
  d.banner.lastChild.textContent = needsLogin(d) ? 'Admin login' : 'Try again';
  d.banner.firstChild.textContent = d.name + ' · ' + message(error);
  render();
}

function updateQueue(d, next) {
  const connected = !d.data;
  d.data = next;
  if (connected) {
    downloads.connected(d);
    if ($('preferences').open && $('configure').value === d.id) fillSettings();
  }
  render();
}

async function watch(d, prompt = true) {
  if (d.controller) return;
  const controller = new AbortController();
  d.controller = controller;
  d.error = null;
  render();
  try {
    // Only a one-way read can suppress login prompts when restoring remote queues.
    if (!d.self) {
      const initial = await call(d.id, 'snapshot', {}, { prompt, signal: controller.signal });
      if (controller.signal.aborted) return;
      updateQueue(d, initial);
    }
    const stream = await open(d.id, 'watch', {}, controller.signal);
    if (controller.signal.aborted) { stream.close(); return; }
    d.stream = stream;
    let buffer = '';
    const decoder = new TextDecoder();
    while (!controller.signal.aborted) {
      const bytes = await stream.read();
      if (!bytes) throw { code: ErrorCode.UNAVAILABLE };
      buffer += decoder.decode(bytes, { stream: true });
      let end;
      while ((end = buffer.indexOf('\n')) !== -1) {
        const next = JSON.parse(buffer.slice(0, end));
        buffer = buffer.slice(end + 1);
        updateQueue(d, next);
      }
    }
  } catch (error) {
    if (!controller.signal.aborted) {
      disconnect(d, error.code === ErrorCode.NOT_FOUND ? { code: DownloadsError.UNSUPPORTED } : error);
      if ($('preferences').open && $('configure').value === d.id) fillSettings();
      downloads.failed(d);
    }
  }
}

function sync(list) {
  const filter = $('filter').value;
  for (const [id, d] of devices) {
    if (!list.some(x => x.id === id)) {
      devices.delete(id);
      disconnect(d);
      d.banner.remove();
    }
  }
  for (const info of list) {
    let d = devices.get(info.id);
    if (!d) {
      const box = document.createElement('ui-banner');
      const retry = document.createElement('ui-button');
      retry.slot = 'actions';
      retry.size = 'small';
      retry.textContent = 'Try again';
      retry.onclick = () => {
        if (!needsLogin(d) || $('filter').value) return watch(d);
        for (const target of devices.values()) if (needsLogin(target)) watch(target);
      };
      box.append(document.createElement('span'), retry);
      $('errors').append(box);
      d = { id: info.id, banner: box };
      devices.set(info.id, d);
    }
    const wasOnline = d.online;
    d.name = info.name;
    d.self = info.self;
    d.online = info.online || info.self;
    if (!d.online) disconnect(d, { code: ErrorCode.UNAVAILABLE });
    else if (!wasOnline) watch(d, false);
  }
  options($('filter'), filter, true);
  render();
}

function fillSettings() {
  const d = devices.get($('configure').value);
  const s = d?.data?.settings;
  $('save').disabled = !s;
  $('upload').value = s?.upload ?? '';
  $('limit').value = s?.download ?? '';
  $('parallel').value = s?.parallel ?? '';
  banner($('preferences'), s ? '' : d?.error ? message(d.error) : 'Connecting…', d?.error && (() => watch(d)));
}

$('configure').onchange = () => {
  const d = devices.get($('configure').value);
  if (d?.error && d.online) watch(d);
  fillSettings();
};
$('settings').onclick = () => {
  options($('configure'), $('filter').value);
  $('configure').onchange();
  $('preferences').showModal();
};
$('save').onclick = async () => {
  const upload = Number($('upload').value);
  const download = Number($('limit').value);
  const parallel = Number($('parallel').value);
  const dialog = $('preferences');
  if (!(upload > 0) || download < 0 || !$('limit').value || !Number.isInteger(parallel) || parallel < 1) {
    banner(dialog, 'Enter a positive upload limit and at least one simultaneous download.');
    return;
  }
  $('save').disabled = true;
  try {
    await call($('configure').value, 'settings', { upload, download, parallel });
    dialog.close();
  } catch (error) { banner(dialog, message(error)); }
  finally { $('save').disabled = false; }
};

document.querySelectorAll('.cancel').forEach(button => {
  button.onclick = () => button.closest('ui-dialog').close();
});
$('tabs').onchange = render;
$('filter').onchange = () => {
  const d = devices.get($('filter').value);
  if (d?.error && d.online) watch(d);
  render();
};
const downloads = createDownloads({ $, nodi, devices, call, open, bytes, message, options, banner, watch });
await nodi.ready();
async function load() {
  try {
    const list = await nodi.devices.list();
    sync(list);
    nodi.devices.subscribe(sync);
    downloads.fromFiles(list);
  } catch (error) { errorNotice(error, load); }
}
load();
