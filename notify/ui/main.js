import { connect, ErrorCode } from '/sdk/nodi.js';
import { createEditor } from './editor.js';

const nodi = await connect();
const byId = id => document.getElementById(id);
const selector = byId('device');
const content = byId('content');
const tabs = byId('tabs');
const add = byId('add');
const names = { email: 'Email', webhook: 'Webhook', bark: 'Bark' };
const icons = { email: 'mail', webhook: 'globe', bark: 'smartphone' };
const timestamp = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'medium' });

let devices = [];
let device;
let generation = 0;
let notice;

function describe(error) {
  switch (error.code) {
    case ErrorCode.SYSTEM_ACCESS_OFF: return 'Turn on system access on this device.';
    case ErrorCode.LOGIN_REQUIRED: return error.message || 'Admin login required.';
    case ErrorCode.DENIED:
    case ErrorCode.CANCELED: return 'Sign in as an administrator to continue.';
    case ErrorCode.NOT_FOUND: return 'Notify is unavailable on this system or the channel no longer exists.';
    case ErrorCode.UNAVAILABLE:
    case ErrorCode.TIMEOUT: return 'Could not connect to the device or notification server.';
    case ErrorCode.BUSY: return 'The device is busy.';
    case ErrorCode.TOO_LARGE: return 'The channel settings are too large.';
    case ErrorCode.INVALID_INPUT:
    case ErrorCode.FAILED: return error.message;
    default: return 'Could not reach Notify on this device.';
  }
}

function call(operation, input = {}, prompt = true) {
  return nodi.devices.call({
    capability: 'plugin.nodihq.notify', version: 1, device: device.id, operation, input, prompt,
  });
}

function empty(text, label, run) {
  add.hidden = true;
  const state = document.createElement('ui-empty');
  state.textContent = text;
  if (label) {
    const button = document.createElement('ui-button');
    button.slot = 'actions';
    button.variant = 'primary';
    button.textContent = label;
    button.addEventListener('click', () => run());
    state.append(button);
  }
  content.replaceChildren(state);
}

function showError(error, retry) {
  notice?.close();
  notice = nodi.notices.show({
    kind: 'error', text: describe(error),
    actions: [{ label: 'Try again', run: () => { notice.close(); retry(); } }],
  });
}

const edit = createEditor(nodi, async (target, input) => {
  if (target !== device?.id) throw new Error('The selected device has changed.');
  let result;
  try {
    result = await call('save', input);
  } catch (error) {
    const message = new Error(describe(error));
    message.retry = [ErrorCode.UNAVAILABLE, ErrorCode.TIMEOUT, ErrorCode.BUSY, ErrorCode.CANCELED, ErrorCode.LOGIN_REQUIRED].includes(error.code);
    throw message;
  }
  if (device?.id === target) {
    generation++;
    renderChannels(result.channels);
  }
});

function addChannel() {
  edit(device.id);
}

async function action(operation, channel, row) {
  if (!row.isConnected || row.disabled) return;
  const test = operation === 'test';
  const button = row.querySelector('ui-button');
  row.disabled = true;
  if (test) button.textContent = 'Sending…';
  notice?.close();
  const target = device.id;
  try {
    const result = await call(operation, { id: channel.id, revision: channel.revision });
    if (device?.id !== target) return;
    if (test) {
      notice = nodi.notices.show({ kind: 'done', text: 'Test sent.' });
      if (tabs.value === 'history') load(false);
    } else if (tabs.value === 'channels') {
      generation++;
      renderChannels(result.channels);
    }
  } catch (error) {
    if (device?.id !== target) return;
    if (test && tabs.value === 'history') load(false);
    showError(error, () => {
      if (row.isConnected && error.code !== ErrorCode.NOT_FOUND) action(operation, channel, row);
      else refresh();
    });
  } finally {
    row.disabled = false;
    button.textContent = 'Send test';
  }
}

function renderChannels(channels) {
  if (!channels.length) {
    empty('Send notifications by Bark, webhook or email.', 'Add channel', addChannel);
    return;
  }
  add.hidden = false;
  const list = document.createElement('ui-list');
  for (const channel of channels) {
    const row = byId('channel-row').content.firstElementChild.cloneNode(true);
    row.querySelector('[slot="icon"]').name = icons[channel.type];
    row.querySelector('.name').textContent = channel.name;
    row.querySelector('.type').textContent = names[channel.type];
    row.querySelector('ui-badge').hidden = !channel.default;
    row.querySelector('[value="make-default"]').hidden = channel.default;
    row.addEventListener('click', event => {
      if (event.target === row) edit(device.id, channel);
    });
    row.querySelector('ui-button').addEventListener('click', () => action('test', channel, row));
    row.querySelector('ui-menu-button').addEventListener('click', event => {
      const item = event.target.closest('ui-menu-item');
      if (!item) return;
      if (item.value === 'edit') edit(device.id, channel);
      else action(item.value, channel, row);
    });
    list.append(row);
  }
  content.replaceChildren(list);
}

function renderHistory(records) {
  if (!records.length) {
    empty('No notifications sent yet.');
    return;
  }
  const list = document.createElement('ol');
  for (const record of records) {
    const row = byId('record-row').content.firstElementChild.cloneNode(true);
    row.querySelector('h3').textContent = record.title;
    row.querySelector('.secondary span').textContent = [record.channel, record.plugin].filter(Boolean).join(' · ');
    const time = row.querySelector('time');
    time.dateTime = record.time;
    time.textContent = timestamp.format(new Date(record.time));
    const status = row.querySelector('ui-status');
    status.variant = record.reason ? 'danger' : 'positive';
    status.textContent = record.reason ? 'Failed' : 'Sent';
    const reason = row.querySelector('.reason');
    reason.hidden = !record.reason;
    reason.textContent = record.reason ?? '';
    list.append(row);
  }
  content.replaceChildren(list);
}

async function load(prompt = true) {
  const ticket = ++generation;
  if (!device) {
    empty('No devices available.', 'Try again', refresh);
    return;
  }
  if (!device.online) {
    empty('This device is offline.', 'Try again', refresh);
    return;
  }
  const history = tabs.value === 'history';
  empty('Loading…');
  try {
    const result = await call(history ? 'history' : 'settings', {}, prompt);
    if (ticket !== generation) return;
    if (history) renderHistory(result.records);
    else renderChannels(result.channels);
  } catch (error) {
    if (ticket === generation) {
      const login = [ErrorCode.DENIED, ErrorCode.CANCELED].includes(error.code);
      empty(describe(error), login ? 'Admin login' : 'Try again', () => load());
    }
  }
}

function updateDevices(members, force = false, prompt = false) {
  const previous = device;
  devices = members;
  device = devices.find(member => member.id === previous?.id)
    ?? devices.find(member => member.self) ?? devices.find(member => member.online) ?? devices[0];
  selector.replaceChildren(...devices.map(member =>
    new Option(member.name + (member.self ? ' (This device)' : member.online ? '' : ' (Offline)'), member.id)));
  selector.value = device?.id ?? '';
  selector.hidden = devices.length <= 1;
  byId('device-name').hidden = !selector.hidden;
  byId('device-name').textContent = device?.name ?? 'Notify';
  if (force || previous?.id !== device?.id || previous?.online !== device?.online) {
    notice?.close();
    load(prompt);
  }
}

async function refresh(prompt = true) {
  const ticket = ++generation;
  try {
    const members = await nodi.devices.list();
    if (ticket === generation) updateDevices(members, true, prompt);
  } catch (error) {
    if (ticket === generation) empty(describe(error), 'Try again', refresh);
  }
}

selector.addEventListener('change', () => {
  device = devices.find(member => member.id === selector.value);
  notice?.close();
  load();
});
tabs.addEventListener('change', () => load());
byId('refresh').addEventListener('click', () => refresh());
add.addEventListener('click', addChannel);
nodi.devices.subscribe(members => updateDevices(members));
await nodi.ready();
refresh(false);
