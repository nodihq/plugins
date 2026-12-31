import { ErrorCode } from '/sdk/nodi.js';
import { validate, calendar } from '../backend/model.js';
import { $, api, el, button, icon, nodi, online, report, localZone, zoneTable } from './common.js';
import { editor } from './editor.js';
import { date, label, history } from './history.js';

let devices = [];
let items = [];
let draft, runs;
let dirty = false, busy = false, generation = 0;
let question;
const refreshed = new Set();

function name(id) {
  return devices.find(d => d.id === id)?.name || 'Unknown device';
}

function sidebar() {
  const query = $('search').value.trim().toLowerCase();
  const rows = items.filter(item => item.name.toLowerCase().includes(query)).map(item => {
    const next = item.next ? date(item.next) : item.triggers.length ? 'Device event' : 'Manual';
    const result = item.pending ? 'Running' : item.last ? label(item.last) : 'No runs';
    const subtitle = [item.paused ? 'Paused' : next, result].join(' · ');
    const row = el('ui-list-item', {
      interactive: true, selected: item.id === draft?.id && item.host === draft.origin,
      title: [item.name, name(item.host), subtitle].join(' · '),
    }, item.name, el('span', { slot: 'subtitle', class: 'summary' }, subtitle,
      el('span', {}, name(item.host))));
    const state = icon(item.pending ? 'play' : item.paused ? 'pause' : 'list-checks');
    state.slot = 'icon';
    state.className = item.pending ? 'running' : item.last || '';
    row.prepend(state);
    row.addEventListener('click', () => leave(() => select(item)));
    return row;
  });
  if (!rows.length) rows.push(el('ui-empty', {}, query ? 'No matches' : 'No shortcuts'));
  $('list').replaceChildren(...rows);
  $('count').textContent = items.length + (items.length === 1 ? ' shortcut' : ' shortcuts');
}

async function refresh(renew = false, prompt = false) {
  const current = ++generation;
  const found = [];
  const unavailable = [];
  try {
    const all = await nodi.devices.list();
    if (current !== generation) return;
    const changed = JSON.stringify(devices.map(d => [d.id, d.online, d.name])) !==
      JSON.stringify(all.map(d => [d.id, d.online, d.name]));
    devices = all;
    const targets = all.filter(online);
    const offline = all.filter(d => !online(d)).map(d => d.name);
    let login = false;
    function failed(device, error, zones = false) {
      if (current !== generation || [ErrorCode.SYSTEM_ACCESS_OFF, ErrorCode.NOT_FOUND].includes(error.code)) return;
      if ([ErrorCode.UNAVAILABLE, ErrorCode.TIMEOUT].includes(error.code)) offline.push(device.name);
      else if ([ErrorCode.DENIED, ErrorCode.CANCELED].includes(error.code)) login = true;
      else if (zones) report(error, () => refresh(true, true));
      else unavailable.push(el('small', {}, 'Cannot load shortcuts on ' + device.name + '.'));
    }
    async function load(device) {
      try {
        const result = await api(device.id, 'list', {}, prompt);
        if (current !== generation) return;
        for (const item of result.items) found.push({ ...item, host: device.id });
        if (renew && !refreshed.has(device.id)) {
          const names = new Set(result.items.map(item => item.zone).filter(Boolean));
          if (names.size) {
            try {
              await api(device.id, 'zones', { zones: [...names].map(zoneTable) }, prompt);
            } catch (error) {
              failed(device, error, true);
              return;
            }
          }
          refreshed.add(device.id);
        }
      } catch (error) {
        failed(device, error);
      }
    }
    for (let i = 0; i < targets.length; i += 8) await Promise.all(targets.slice(i, i + 8).map(load));
    if (current !== generation) return;
    items = found.sort((a, b) => a.name.localeCompare(b.name));
    if (unavailable.length) unavailable.push(button('Try again', () => refresh(true, true), { size: 'small' }));
    if (login) unavailable.unshift(el('small', {}, 'Sign in as admin to load shortcuts.'),
      button('Admin login', () => refresh(true, true), { size: 'small' }));
    if (offline.length) {
      const text = 'Offline: ' + offline.sort().join(', ') + '.';
      unavailable.push(el('small', { class: 'offline', title: text }, text));
    }
    $('availability').replaceChildren(...unavailable);
    sidebar();
    if (!draft) {
      $('empty').replaceChildren(items.length ? 'Select a shortcut' : 'No shortcuts yet',
        button('New shortcut', create, { slot: 'actions', variant: 'primary' }));
    } else {
      if (changed && !busy && !document.querySelector('ui-dialog')) editor(draft, devices, mark);
      const item = items.find(i => i.host === draft.origin && i.id === draft.id);
      if (item && !busy && !runs.watching()) {
        draft.pending = item.pending;
        toolbar();
      }
    }
  } catch (error) {
    if (current === generation) report(error, () => refresh(true));
  }
}

function toolbar() {
  if (!draft) return;
  const paused = draft.config.paused;
  $('title').textContent = (dirty ? '• ' : '') + (paused ? 'Paused · ' : '') + (draft.config.name || 'New shortcut');
  $('save').disabled = !dirty && !!draft.id;
  $('run').hidden = !!draft.pending;
  $('stop').hidden = !draft.pending;
  $('run').title = dirty || !draft.id ? 'Save and run' : 'Run';
  $('pause').textContent = paused ? 'Resume' : 'Pause';
  $('delete').disabled = !draft.id || !!draft.pending;
}

function mark() {
  question?.close();
  dirty = true;
  toolbar();
}

function leave(next) {
  if (busy) return;
  if (!dirty) return next();
  question?.close();
  question = nodi.notices.show({
    kind: 'question', text: 'Discard unsaved changes?',
    actions: [
      { label: 'Cancel', run: () => question.close() },
      { label: 'Discard', variant: 'danger', run: () => { question.close(); next(); } },
    ],
  });
}

async function action(fn, retry = true) {
  if (busy) return;
  busy = true;
  question?.close();
  $('workspace').inert = true;
  $('new').disabled = true;
  try {
    await fn();
  } catch (error) {
    const owner = draft;
    report(error, retry ? () => { if (owner === draft) action(fn); } : undefined);
  } finally {
    busy = false;
    $('workspace').inert = false;
    $('new').disabled = false;
    toolbar();
  }
}

function tab(value) {
  $('tabs').value = value;
  $('history').hidden = value !== 'history';
  $('editor').hidden = value !== 'edit';
  $('history').window = value === 'history' ? nodi.window : null;
}

function show(data, modified = false) {
  runs?.close();
  draft = data;
  dirty = modified;
  $('empty').hidden = true;
  $('workspace').hidden = false;
  tab('edit');
  $('editor').scrollTop = 0;
  const field = editor(draft, devices, mark);
  runs = history(draft, devices, pending => {
    draft.pending = pending;
    toolbar();
    refresh();
  });
  sidebar();
  toolbar();
  if (!data.id) nodi.window.focus(field);
}

function create() {
  const host = devices.find(d => d.self)?.id || devices.find(online)?.id || '';
  show({ host, zone: localZone, config: { name: '', paused: false, triggers: [], main: [], success: [], failure: [] } });
}

function select(item) {
  action(async () => {
    const saved = await api(item.host, 'get', { id: item.id });
    show({ ...saved, origin: item.host, host: item.host, zone: saved.zone || localZone });
  });
}

async function save() {
  const { config, host, id, version, origin } = draft;
  const problem = validate(config, host);
  if (problem) throw new Error(problem);
  if (!devices.some(d => d.id === host && online(d))) throw new Error('The selected device is offline.');
  const zone = config.triggers.some(calendar) ? zoneTable(draft.zone) : null;
  let saved;
  if (origin && origin !== host) {
    if (draft.pending) throw new Error('Stop the shortcut before moving it.');
    if (!devices.some(d => d.id === origin && online(d))) throw new Error('The original device is offline. The shortcut cannot move yet.');
    const previous = await api(origin, 'get', { id });
    if (previous.pending) throw new Error('Stop the shortcut before moving it.');
    if (previous.version !== version) throw new Error('This shortcut changed. Open it again before moving it.');
    // Stage a paused copy. Even a lost response or a closed window cannot
    // leave two schedules enabled. Only resume after confirmed deletion.
    const staged = await api(host, 'save', { config: { ...config, paused: true }, zone });
    try {
      await api(origin, 'delete', { id, version });
    } catch (error) {
      if (![ErrorCode.UNAVAILABLE, ErrorCode.TIMEOUT, ErrorCode.CANCELED].includes(error.code)) {
        await api(host, 'delete', staged).catch(() => {});
      } else {
        nodi.notices.show({ kind: 'error', text: 'Move interrupted. The new copy is paused. Check both devices before resuming.' });
      }
      refresh();
      throw error;
    }
    Object.assign(draft, staged, { origin: host });
    saved = config.paused ? staged : await api(host, 'save', { ...staged, config, zone });
  } else {
    saved = await api(host, 'save', id ? { id, version, config, zone } : { config, zone });
  }
  Object.assign(draft, saved, { origin: host });
  dirty = false;
  toolbar();
  refresh();
}

async function run() {
  if (!draft.id || dirty) await save();
  const { run } = await api(draft.origin, 'run', { id: draft.id, version: draft.version });
  draft.pending = run.status === 'skipped' ? null : run.id;
  tab('history');
  runs.open(run.id, true);
  refresh();
}

async function remove() {
  await api(draft.origin, 'delete', { id: draft.id, version: draft.version });
  runs.close();
  draft = undefined;
  dirty = false;
  $('workspace').hidden = true;
  $('empty').hidden = false;
  $('empty').replaceChildren('Select a shortcut');
  refresh();
}

$('more').addEventListener('click', event => {
  const choice = event.target.closest('ui-menu-item')?.value;
  if (choice === 'duplicate') leave(() => {
    const config = structuredClone(draft.config);
    config.name += ' copy';
    show({ host: draft.host, zone: draft.zone, config }, true);
  });
  if (choice === 'delete') leave(() => action(remove));
  if (choice === 'pause') {
    draft.config.paused = !draft.config.paused;
    const persist = draft.id && !dirty;
    mark();
    if (persist) action(save);
  }
});
$('tabs').addEventListener('change', () => {
  tab($('tabs').value);
  if ($('tabs').value === 'history') {
    if (draft.pending) runs.open(draft.pending, true);
    else runs.list();
  }
});
$('run').addEventListener('click', () => action(run, false));
$('stop').addEventListener('click', () => {
  const { origin, id, pending } = draft;
  action(async () => {
    await api(origin, 'stop', { id, run: pending });
    refresh();
  });
});
$('save').addEventListener('click', () => action(save));
$('new').addEventListener('click', () => leave(create));
$('search').addEventListener('input', sidebar);
$('refresh').addEventListener('click', () => refresh(true, true));

nodi.window.onClose(() => {
  if (!dirty && !busy) return true;
  leave(() => nodi.window.remove());
  return false;
});
nodi.devices.subscribe(() => refresh(true));
nodi.window.subscribe(visible => { if (visible) refresh(true); });
await nodi.ready();
await refresh(true);
setInterval(() => { if (nodi.window.visible && !busy) refresh(); }, 15000);
