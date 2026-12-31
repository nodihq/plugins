import { connect, ErrorCode } from '/sdk/nodi.js';
import { chart } from './chart.js';
import { editor } from './editor.js';

const nodi = await connect();
const el = id => document.getElementById(id);
const nav = el('nav');
const article = document.querySelector('article');
let members = [];
let current = null;
let selected = null;
let generation = 0;
let refreshTimer;
let busy = false;

function devices() {
  return members;
}

function call(device, operation, input, prompt = false) {
  return nodi.devices.call({ device, capability: 'plugin.nodihq.uptime', version: 1, operation, input, prompt });
}

function describe(err) {
  switch (err.code) {
    case ErrorCode.LOGIN_REQUIRED: return err.message || 'Admin login required.';
    case ErrorCode.DENIED:
    case ErrorCode.CANCELED: return 'Sign in as an admin to continue.';
    case ErrorCode.SYSTEM_ACCESS_OFF: return 'Turn on system access on this device.';
    case ErrorCode.UNAVAILABLE:
    case ErrorCode.TIMEOUT: return 'Can’t reach the device. Check the connection.';
    case ErrorCode.NOT_FOUND: return 'Uptime is unavailable on this system or the check no longer exists.';
    case ErrorCode.BUSY: return 'The check may have changed. Refresh and try again.';
    case ErrorCode.TOO_LARGE: return 'There isn’t enough room for this check on the device.';
    case ErrorCode.INVALID_INPUT:
    case ErrorCode.BAD_REQUEST: return 'Check the address and settings.';
    default: return 'Couldn’t complete the request.';
  }
}

async function channels(device, prompt = false) {
  try {
    const result = await nodi.devices.call({
      device, capability: 'plugin.nodihq.notify', version: 1, operation: 'channels', input: {}, prompt,
    });
    const list = result.channels.filter(c => c && typeof c.id === 'string' && /^[a-z0-9-]{1,64}$/.test(c.id)
      && typeof c.name === 'string' && ['bark', 'email', 'webhook'].includes(c.type));
    return { list, issue: list.length ? '' : 'Notify has no channels on this device.' };
  } catch (err) {
    const issue = {
      [ErrorCode.NOT_FOUND]: 'Notify is missing on this device.',
      [ErrorCode.DENIED]: 'Sign in as admin or check that Notify is enabled.',
      [ErrorCode.LOGIN_REQUIRED]: err.message,
      [ErrorCode.UNAVAILABLE]: 'Notify is offline. Checks will continue.',
    }[err.code] || describe(err);
    return { issue, list: [] };
  }
}

function element(tag, text, className) {
  const node = document.createElement(tag);
  if (text != null) node.textContent = text;
  if (className) node.className = className;
  return node;
}

function banner(text, retry, login = false) {
  const bar = element('ui-banner', text);
  bar.variant = 'caution';
  if (retry) {
    const button = element('ui-button', login ? 'Admin login' : 'Try again');
    button.size = 'small';
    button.slot = 'actions';
    button.addEventListener('click', () => refresh(true));
    bar.append(button);
  }
  return bar;
}

function status(node, value) {
  node.textContent = value;
  const variant = { Up: 'positive', Down: 'danger', Retrying: 'caution', 'No network': 'caution' }[value];
  if (variant) node.setAttribute('variant', variant);
  else node.removeAttribute('variant');
}

const ratio = item => item.uptime == null ? '—' : item.uptime.toFixed(2).replace(/\.00$/, '') + '%';
const latency = item => item.ms ? (item.ms < 1000 ? item.ms + ' ms' : (item.ms / 1000).toFixed(2) + ' s') : '—';
const date = time => new Date(time * 1000).toLocaleString(undefined, {
  month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit',
});
function duration(seconds) {
  if (seconds < 60) return seconds + 's';
  if (seconds < 3600) return Math.floor(seconds / 60) + 'm ' + seconds % 60 + 's';
  return Math.floor(seconds / 3600) + 'h ' + Math.floor(seconds / 60) % 60 + 'm';
}

function row(item, node = element('ui-list-item')) {
  node.interactive = true;
  node.title = item.name;
  const label = element('span', item.name, 'truncate');
  const source = element('span', item.origin + ' · ' + item.method.toUpperCase(), 'subtitle truncate');
  source.slot = 'subtitle';
  if (item.alertError) {
    source.prepend(element('span', 'Alert failed · ', 'bad'));
    source.title = item.alertError;
  }
  const values = element('span', null, 'values');
  values.slot = 'end';
  const state = element('ui-status');
  status(state, item.state);
  values.append(state, element('span', latency(item)), element('span', ratio(item)));
  node.replaceChildren(label, source, values);
  node.onclick = () => openDetail(item);
  return node;
}

async function listDevice(d, prompt) {
  if (!d.online) return { offline: d.name };
  try {
    const items = [];
    let after = '';
    do {
      const page = await call(d.id, 'list', { after }, prompt);
      for (const item of page.items) items.push({ ...item, device: d.id, origin: d.name });
      after = page.after;
    } while (after);
    return { items };
  } catch (err) {
    if ([ErrorCode.SYSTEM_ACCESS_OFF, ErrorCode.NOT_FOUND].includes(err.code)) return {};
    if ([ErrorCode.UNAVAILABLE, ErrorCode.TIMEOUT].includes(err.code)) return { offline: d.name };
    if ([ErrorCode.DENIED, ErrorCode.CANCELED].includes(err.code)) return { login: true };
    return { issue: d.name + ' · ' + describe(err) };
  }
}

async function overview(request, prompt) {
  const all = devices();
  el('add').disabled = !all.some(d => d.online);
  const remaining = [...all];
  const results = [];
  // Keep room in the window request budget for edits and retries.
  await Promise.all(Array.from({ length: Math.min(6, all.length) }, async () => {
    while (remaining.length && request === generation) {
      results.push(await listDevice(remaining.shift(), prompt));
    }
  }));
  if (request !== generation) return;
  const items = results.flatMap(r => r.items || []).sort((a, b) => a.name.localeCompare(b.name) || a.origin.localeCompare(b.origin));
  const warnings = results.filter(r => r.issue).map(r => banner(r.issue, true));
  if (results.some(r => r.login)) warnings.unshift(banner('Sign in as admin to load remote checks.', true, true));
  const offline = results.filter(r => r.offline).map(r => r.offline).sort();
  if (offline.length) {
    const line = element('small', 'Offline: ' + offline.join(', ') + '.', 'offline truncate');
    line.title = line.textContent;
    warnings.push(line);
  }
  el('warnings').replaceChildren(...warnings);
  el('table').hidden = !items.length;
  el('empty').hidden = items.length > 0 || warnings.length > 0 && !results.some(r => r.items);
  el('empty').textContent = all.length ? 'No checks yet.' : 'No devices available.';
  const down = items.filter(i => i.state === 'Down').length;
  el('count').textContent = down ? down + ' down' : String(items.length);
  el('count').classList.toggle('bad', down > 0);
  const key = JSON.stringify(items);
  if (key !== rendered) {
    // Keep the row that navigation focused when measurements change.
    const rows = el('rows');
    const old = new Map([...rows.children].map(node => [node.dataset.key, node]));
    let next = rows.firstChild;
    for (const item of items) {
      const id = item.device + '/' + item.id;
      const node = row(item, old.get(id));
      old.delete(id);
      node.dataset.key = id;
      if (node !== next) rows.insertBefore(node, next);
      next = node.nextSibling;
    }
    for (const node of old.values()) node.remove();
    rendered = key;
  }
}
let rendered = '';

function incidents(data) {
  const rows = data.outages.map(o => {
    const entry = element('div', null, 'incident');
    const time = duration(Math.max(0, (o.end || data.now) - o.start));
    entry.append(element('span', date(o.start)), element('span', o.end ? time : time + ' · ongoing', o.end ? '' : 'bad'),
      element('span', o.reason));
    return entry;
  });
  el('outages').replaceChildren(...(rows.length ? rows : [element('ui-empty', 'No outages recorded.')]));
  el('older').hidden = !data.older;
  el('older').disabled = false;
}

function render(data, device, info, days) {
  article.hidden = false;
  el('title').textContent = data.name;
  el('title').title = data.name;
  status(el('state'), data.state);
  el('reason').textContent = data.reason;
  el('origin').textContent = device.name + ' · ' + data.method.toUpperCase() + ' · ' + data.config.minutes + ' min';
  el('response').textContent = latency(data);
  el('ratio').textContent = ratio(data);
  el('checked').textContent = data.last ? date(data.last) : '—';
  el('pause').textContent = data.paused ? 'Resume' : 'Pause';
  el('certificate').hidden = !data.expiry;
  el('expiry').textContent = data.expiry ? new Date(data.expiry * 1000).toLocaleString(undefined, {
    year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit',
  }) : '';
  el('expiry').classList.toggle('bad', data.expiry > 0 && data.expiry - data.now < 14 * 86400);
  const { mute, channel } = data.config;
  const picked = info.list.find(c => c.id === channel);
  el('alerts').textContent = mute ? 'Off' : !channel ? 'Nodi notifications' : info.issue || picked?.name || 'Channel unavailable';
  el('alert').replaceChildren(...(data.alertError ? [banner('Alert failed. ' + data.alertError)] : []));
  chart(data, days);
  incidents(data);
}

async function details(request, prompt) {
  const { id, device } = selected;
  const days = Number(el('range').value);
  const d = devices().find(item => item.id === device);
  if (!d?.online) {
    el('problem').replaceChildren(banner('Device offline. Its checks can’t be viewed or moved.', true));
    article.hidden = el('loading').hidden = true;
    current = null;
    actions();
    return;
  }
  try {
    const data = await call(device, 'detail', { id, days }, prompt);
    while (data.before && request === generation) {
      const page = await call(device, 'detail', { id, days, before: data.before }, prompt);
      data.points = page.points.concat(data.points);
      data.before = page.before;
    }
    const info = !data.config.mute && data.config.channel ? await channels(device, prompt) : { list: [] };
    if (request !== generation) return;
    // Retain older pages the reader has already expanded.
    if (current?.outages.length > data.outages.length && data.older) {
      data.outages.push(...current.outages.filter(o => o.start < data.older && (!o.end || o.end >= data.now - 30 * 86400)));
      data.older = current.older;
    }
    current = { ...data, device };
    el('problem').replaceChildren();
    render(current, d, info, days);
  } catch (err) {
    if (request !== generation) return;
    current = null;
    article.hidden = true;
    el('problem').replaceChildren(banner(describe(err), true, [ErrorCode.DENIED, ErrorCode.CANCELED].includes(err.code)));
  }
  if (request === generation) {
    el('loading').hidden = true;
    actions();
  }
}

function actions() {
  for (const id of ['pause', 'edit', 'more']) el(id).disabled = busy || !current;
}

async function refresh(prompt = false, updateMembers = false) {
  clearTimeout(refreshTimer);
  const request = ++generation;
  if (!nodi.window.visible) return;
  try {
    if (updateMembers || prompt) {
      const next = await nodi.devices.list();
      if (request !== generation) return;
      members = next;
    }
    if (selected) await details(request, prompt);
    else await overview(request, prompt);
  } catch (err) {
    if (request === generation) {
      el(selected ? 'problem' : 'warnings').replaceChildren(banner(describe(err), true, [ErrorCode.DENIED, ErrorCode.CANCELED].includes(err.code)));
      el(selected ? 'loading' : 'empty').hidden = true;
    }
  } finally {
    if (request === generation) refreshTimer = setTimeout(() => refresh(false, true), 20000);
  }
}

function openDetail(item) {
  selected = item;
  current = null;
  el('title').textContent = item.name;
  el('title').title = item.name;
  el('loading').hidden = false;
  el('problem').replaceChildren();
  article.hidden = true;
  el('range').value = '1';
  actions();
  nav.push('detail');
  el('details').scrollTop = 0;
  refresh(true);
}

function leave() {
  selected = current = null;
  refresh();
}

function back() {
  if (!nav.pop()) leave();
}

nav.addEventListener('change', event => {
  if (event.target === nav && event.detail.name === 'overview') leave();
});
nav.window = nodi.window;

const openEditor = editor({
  devices, call, channels, describe,
  saved(result, device, editing) {
    if (result.copied) {
      nodi.notices.show({ kind: 'error', text: 'Saved on the new device. Remove the original check when it reconnects.' });
      back();
    } else if (editing) {
      selected = { device, id: result.id };
      current = null;
      actions();
      refresh();
    } else back();
  },
});

function retry(err, run) {
  const notice = nodi.notices.show({
    kind: 'error', text: describe(err),
    actions: [{ label: 'Try again', run: () => { notice.close(); run(); } }],
  });
}

async function change(op, item) {
  if (busy || !item) return;
  busy = true;
  actions();
  const { device, id, revision } = item;
  try {
    await call(device, op, { id, revision, paused: !item.paused }, true);
    if (op === 'delete' && selected?.id === id && selected.device === device) back();
    else refresh();
  } catch (err) {
    retry(err, () => change(op, item));
  } finally {
    busy = false;
    actions();
  }
}

el('older').addEventListener('click', async () => {
  const item = current;
  if (!item?.older) return;
  el('older').disabled = true;
  try {
    const next = await call(item.device, 'detail', { id: item.id, older: item.older }, true);
    if (item !== current) return;
    item.outages.push(...next.outages);
    item.older = next.older;
    incidents(item);
  } catch (err) {
    if (item === current) retry(err, () => {
      if (item === current) el('older').click();
    });
  } finally {
    if (item === current) el('older').disabled = false;
  }
});

function showEditor(item) {
  nav.window = null;
  openEditor(item);
}

el('editor').addEventListener('close', () => {
  nav.window = nodi.window;
});
el('range').addEventListener('change', () => refresh(true));
el('refresh').addEventListener('click', () => refresh(true));
el('add').addEventListener('click', () => showEditor());
el('edit').addEventListener('click', () => showEditor(current));
el('pause').addEventListener('click', () => change('pause', current));
el('delete').addEventListener('click', () => change('delete', current));
nodi.notices.attach(el('app'), () => nodi.window.focus(el(selected ? 'edit' : 'refresh')));
nodi.devices.subscribe(next => { members = next; refresh(); });
nodi.window.subscribe(visible => {
  if (visible) refresh(false, true);
  else { clearTimeout(refreshTimer); generation++; }
});
await nodi.ready();
refresh(false, true);

