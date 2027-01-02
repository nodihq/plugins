import { connect, ErrorCode } from '/sdk/nodi.js';
import { Table } from './table.js';
import { readSnapshots } from './stream.js';

const nodi = await connect();
const byId = id => document.getElementById(id);
const device = byId('device');
const tabs = byId('tabs');
const search = byId('search');
const refresh = byId('refresh');
const retry = byId('retry');
const table = new Table(nodi, draw, openMenu);
const queries = { processes: '', services: '' };
const labels = { end: 'End', force: 'Force end', start: 'Start', stop: 'Stop', restart: 'Restart' };
const capability = 'plugin.nodihq.processes';
let view = 'processes';
let current;
let watch;
let platform;
let loading = true;
let warning = '';
let problem = '';
let question;
let busy = false;

function explain(error, operation) {
  switch (error.code) {
    case ErrorCode.DENIED: return 'Permission denied.';
    case ErrorCode.SYSTEM_ACCESS_OFF: return 'System access is off on this device.';
    case ErrorCode.LOGIN_REQUIRED: return error.message || 'Admin login required.';
    case ErrorCode.CANCELED: return 'Admin login required.';
    case ErrorCode.NOT_FOUND:
      if (operation === 'end') return 'This process has already ended.';
      if (operation === 'service') return 'This service no longer exists.';
      return 'Processes isn’t supported on this system.';
    case ErrorCode.UNAVAILABLE: return 'Can’t connect to this device.';
    case ErrorCode.TIMEOUT: return 'The device took too long to respond.';
    case ErrorCode.BUSY: return 'The device is busy.';
    default: return operation ? 'The device couldn’t complete this action.' : 'Couldn’t load the list.';
  }
}

function availableActions(row) {
  if (view === 'processes') {
    const disabled = !(row?.pid > 0 && row?.started > 0);
    return { end: disabled, force: disabled };
  }
  const changing = ['Starting', 'Stopping', 'Pausing', 'Resuming'].includes(row?.state);
  const stopped = ['Stopped', 'Failed'].includes(row?.state);
  return {
    start: !row || changing || ['Running', 'Active', 'Active (exited)'].includes(row.state),
    stop: !row || changing || stopped,
    restart: !row || changing,
  };
}

function draw() {
  const row = table.selected;
  const services = view === 'services';
  const empty = problem || (table.all.length ? 'No matches' : warning || (loading ? 'Loading…' : 'No ' + view));
  byId('empty').hidden = table.rows.length > 0;
  byId('message').textContent = empty;
  retry.hidden = !problem;
  retry.textContent = problem === 'Admin login required.' ? 'Admin login' : 'Try again';
  refresh.hidden = !services;
  refresh.disabled = loading || !watch?.connection;
  byId('note').textContent = services ? (table.all.length ? warning : '') : '100% CPU = one core';
  const name = row ? (services ? row.name : [row.name, 'PID ' + row.pid, row.user].filter(Boolean).join(' · ')) : '';
  byId('name').textContent = name;
  byId('name').title = name;
  const detail = row ? (services ? row.description : row.command) : '';
  if (byId('detail').textContent !== detail) byId('detail').textContent = detail;
  const actions = availableActions(row);
  for (const id of Object.keys(labels)) {
    byId(id).hidden = !Object.hasOwn(actions, id);
    byId(id).disabled = busy || !!question || !watch?.connection || actions[id] !== false;
  }
}

function stopWatching() {
  const old = watch;
  watch = null;
  old?.controller.abort();
  old?.connection?.close();
}

async function subscribe(reset = false) {
  stopWatching();
  question?.close();
  problem = warning = '';
  loading = true;
  if (reset) {
    table.setView(view, search.value);
    table.grid.scrollTop = 0;
  }
  draw();
  if (!nodi.window.visible) return;
  if (!current || !current.online) {
    problem = current ? 'This device is offline.' : 'No devices available.';
    table.update([]);
    return;
  }
  const session = { controller: new AbortController() };
  watch = session;
  try {
    const connection = await nodi.devices.open({
      device: current.id, capability, version: 1, operation: 'watch',
      input: { view }, signal: session.controller.signal,
    });
    if (watch !== session) {
      connection.close();
      return;
    }
    session.connection = connection;
    await readSnapshots(connection, view, (rows, os, notice) => {
      if (watch !== session) return;
      platform = os;
      warning = notice;
      loading = false;
      table.update(rows);
    });
  } catch (error) {
    if (watch !== session) return;
    stopWatching();
    // A restored window without focus cannot open the admin prompt.
    problem = [ErrorCode.DENIED, ErrorCode.CANCELED].includes(error.code)
      ? 'Admin login required.' : explain(error);
    question?.close();
    table.update([]);
  }
}

function refreshNow() {
  const session = watch;
  if (!session?.connection || !nodi.window.visible) return;
  session.connection.write(new Uint8Array([1])).catch(() => {
    // read() reports the cause if the stream ended during this write.
  });
}

function chooseDevice(next) {
  const changed = current?.id !== next?.id;
  const restart = changed || current?.online !== next?.online || !watch;
  current = next;
  device.value = next?.id ?? '';
  if (changed) platform = null;
  if (restart) subscribe(changed);
}

let devices = [];
function syncDevices(list) {
  devices = list;
  device.replaceChildren(...devices.map(d => new Option(d.name + (d.self ? ' (This device)' : d.online ? '' : ' (Offline)'), d.id)));
  device.disabled = !devices.length;
  chooseDevice(devices.find(d => d.id === current?.id) ?? devices.find(d => d.self)
    ?? devices.find(d => d.online) ?? devices[0]);
}

async function loadDevices() {
  try {
    syncDevices(await nodi.devices.list());
  } catch (error) {
    stopWatching();
    problem = explain(error);
    table.update([]);
  }
}

async function perform(id, row, target) {
  if (busy || !nodi.window.visible || current?.id !== target.id || !devices.some(d => d.id === target.id)) return;
  const process = id === 'force' || id === 'end';
  const operation = process ? 'end' : 'service';
  const input = process ? { pid: row.pid, started: row.started, force: id === 'force' }
    : { name: row.name, scope: row.scope, action: id };
  busy = true;
  draw();
  try {
    await nodi.devices.call({ device: target.id, capability, version: 1, operation, input });
  } catch (error) {
    const retryable = [ErrorCode.BUSY, ErrorCode.LOGIN_REQUIRED, ErrorCode.CANCELED].includes(error.code);
    const text = id === 'end' && error.code === ErrorCode.INVALID_INPUT
      ? 'This process has no windows. Only Force end is available.' : explain(error, operation);
    const notice = nodi.notices.show({
      kind: 'error', text, detail: target.name + ' · ' + (row.name || 'PID ' + row.pid),
      actions: retryable ? [{ label: 'Try again', run: () => {
        notice.close();
        if (current?.id === target.id && table.selected?.id === row.id) act(id, row);
      } }] : [],
    });
  } finally {
    busy = false;
    draw();
    if (current?.id === target.id && view === (process ? 'processes' : 'services')) refreshNow();
  }
}

function act(id, row = table.selected) {
  if (!row || !current || byId(id).disabled || byId(id).hidden || row.id !== table.selected?.id) return;
  const target = current;
  if (id === 'start') {
    perform(id, row, target);
    return;
  }
  const item = view === 'processes' ? (row.name ? row.name + ' (PID ' + row.pid + ')' : 'PID ' + row.pid)
    : row.name + (platform === 'windows' ? '' : row.scope === 'system' ? ' (System)' : ' (User)');
  const label = labels[id];
  const notice = nodi.notices.show({
    kind: 'question',
    text: label + ' ' + item + '?',
    detail: target.name,
    actions: [
      { label: 'Cancel', run: () => notice.close() },
      { label, variant: id === 'restart' ? 'primary' : 'danger', run: () => {
        notice.close();
        perform(id, row, target);
      } },
    ],
    onClose: () => { question = null; draw(); },
  });
  question = notice;
  draw();
}

async function openMenu(x, y) {
  const row = table.selected;
  const session = watch;
  if (!row || !session || busy || question) return;
  const items = Object.keys(availableActions(row)).map(id => ({
    id, label: labels[id], disabled: byId(id).disabled, danger: id === 'force' || id === 'stop',
  }));
  try {
    const chosen = await nodi.menu.open({ x, y, items });
    if (chosen && session === watch) act(chosen, row);
  } catch (error) {
    if (error.code !== ErrorCode.CANCELED) nodi.notices.show({ kind: 'error', text: 'Couldn’t open the menu.' });
  }
}

for (const id of Object.keys(labels)) {
  byId(id).addEventListener('click', event => { if (event.isTrusted) act(id); });
}
device.addEventListener('change', () => chooseDevice(devices.find(d => d.id === device.value)));
tabs.addEventListener('change', () => {
  view = tabs.value;
  search.placeholder = view === 'services' ? 'Search services' : 'Search name, PID or command';
  search.value = queries[view];
  subscribe(true);
});
search.addEventListener('input', () => {
  queries[view] = table.query = search.value;
  table.grid.scrollTop = 0;
  table.update(table.all);
});
refresh.addEventListener('click', refreshNow);
retry.addEventListener('click', loadDevices);
nodi.devices.subscribe(syncDevices);
nodi.window.subscribe(visible => {
  if (visible) loadDevices();
  else stopWatching();
});
window.addEventListener('pagehide', stopWatching);
table.setView(view, '');
await nodi.ready();
if (nodi.window.visible) loadDevices();
