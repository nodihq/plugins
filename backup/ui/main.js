import { ErrorCode } from '/sdk/nodi.js';
import {
  $, address, bytes, call, date, describe, deviceName, devices, el, errorBar,
  nodi, notice, online, showPlace,
} from './api.js';
import { openRestore, pick } from './browse.js';

const days = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const zone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
const hosts = new Map();
const selected = () => tasks.find(task => task.id === selection);
let tasks = [];
let selection = '';
let historyKey = '';
let reports = [];
let historyRequest = 0;
let detailsRequest = 0;
let sidebarKey = '';
let poll;
let refreshID = 0;

for (const button of document.querySelectorAll('[data-close]')) {
  button.onclick = () => button.closest('ui-dialog').close();
}
for (const [index, day] of days.entries()) $('day').append(new Option(day, index));

function schedule(plan) {
  if (plan.frequency === 'manual') return 'Manually';
  const when = plan.frequency === 'hourly' ? 'Hourly'
    : (plan.frequency === 'weekly' ? days[plan.day] : 'Daily') + ' at ' + plan.at;
  return when + ' · ' + plan.zone;
}

function status(t) {
  if (t.running) return t.running.restore ? 'Restoring' : 'Backing up';
  if (t.queued) return 'Queued';
  if (t.waiting) return 'Waiting for source';
  if (t.failed) return 'Needs attention';
  return deviceName(t.to.device);
}

function renderList() {
  const unavailable = [...devices.values()].filter(d => !online(d) || hosts.get(d.id)?.error);
  const key = JSON.stringify([
    tasks.map(t => [t.id, t.name, status(t), t.id === selection]),
    unavailable.map(d => [d.id, d.name, hosts.get(d.id)?.error]),
  ]);
  if (key === sidebarKey) return;
  sidebarKey = key;
  $('count').textContent = tasks.length + (tasks.length === 1 ? ' task' : ' tasks');
  $('tasks').replaceChildren();
  for (const t of tasks) {
    const item = el('ui-list-item', t.name, { interactive: '', title: t.name });
    item.append(el('ui-icon', null, { name: 'folder', slot: 'icon' }));
    item.append(el('span', status(t), { slot: 'subtitle' }));
    item.selected = t.id === selection;
    item.onclick = () => {
      selection = t.id;
      $('task').scrollTop = 0;
      render();
    };
    $('tasks').append(item);
  }
  $('unavailable').replaceChildren();
  if (unavailable.length) {
    $('unavailable').append(el('h3', 'Tasks unavailable'));
    for (const d of unavailable) {
      const row = el('p', d.name);
      row.append(el('small', online(d) ? hosts.get(d.id).error : 'Offline'));
      $('unavailable').append(row);
    }
    const retry = el('ui-button', 'Try again', { size: 'small' });
    retry.onclick = refresh;
    $('unavailable').append(retry);
  }
}

function render() {
  renderList();
  const t = selected();
  $('task').hidden = !t;
  $('empty').hidden = Boolean(t);
  if (!t) {
    $('empty-text').textContent = 'No backups on available devices';
    historyKey = '';
    historyRequest++;
    detailsRequest++;
    return;
  }
  const busy = Boolean(t.queued || t.running);
  $('title').textContent = t.name;
  showPlace('source', t.from);
  showPlace('target', t.to);
  $('schedule').textContent = schedule(t.plan);
  if (t.next) $('schedule').append(el('small', 'Next run · ' + date(t.next)));
  $('keep').textContent = t.days + (t.days === 1 ? ' day' : ' days');
  $('menu').disabled = busy;
  $('run').hidden = busy;
  $('stop').hidden = !busy;
  $('restore').disabled = busy;
  $('live').hidden = !busy;
  const p = hosts.get(t.to.device)?.progress;
  const running = hosts.get(t.to.device)?.active === t.id && p;
  if (busy) {
    $('state').textContent = running && p.stopping ? 'Stopping…' : status(t);
    $('stop').disabled = Boolean(running && p.stopping);
    $('current').textContent = running ? p.current : '';
    $('amount').textContent = running ? (p.added + p.updated + p.skipped + p.failed).toLocaleString() +
      ' processed · ' + bytes(p.sent) + ' transferred' : '';
    $('rate').textContent = running ? bytes(p.sent / Math.max(1, p.elapsed / 1000)) + '/s' : '';
  }
  const key = [t.id, t.last].join('/');
  if (key !== historyKey) {
    historyKey = key;
    loadHistory(t);
  }
}

async function refresh() {
  clearTimeout(poll);
  const id = ++refreshID;
  if (!nodi.window.visible) return;
  try {
    const members = await nodi.devices.list();
    if (id !== refreshID) return;
    devices.clear();
    for (const d of members) devices.set(d.id, d);
    $('new').disabled = $('create').disabled = false;
    await Promise.all(members.filter(online).map(async d => {
      let data;
      try {
        data = await call(d.id, 'list');
        // The device that answered owns the queue. Never route commands
        // using a different destination supplied in a remote result.
        data.tasks = (data.tasks || []).filter(t => t?.to?.device === d.id && t.from && t.plan);
      } catch (error) {
        data = { error: error.code === ErrorCode.NOT_FOUND ? 'Plugin unavailable' : describe(error) };
      }
      if (id === refreshID) hosts.set(d.id, data);
    }));
    if (id !== refreshID) return;
    tasks = members.filter(online).flatMap(d => hosts.get(d.id)?.tasks || []);
    if (!selected()) selection = tasks[0]?.id || '';
    render();
  } catch (error) {
    if (id === refreshID) notice(error, refresh);
    return;
  }
  if (id === refreshID) poll = setTimeout(refresh, tasks.some(t => t.running || t.queued) ? 1000 : 15000);
}

function retryRow(error, retry) {
  const bar = el('ui-banner', describe(error), { variant: 'danger' });
  const button = el('ui-button', 'Try again', { size: 'small', slot: 'actions' });
  button.onclick = retry;
  bar.append(button);
  return bar;
}

async function loadHistory(t) {
  const request = ++historyRequest;
  detailsRequest++;
  $('history').hidden = true;
  $('result').replaceChildren(el('small', t.last ? 'Loading…' : 'No runs yet'));
  if (!t.last) return;
  try {
    const data = await call(t.to.device, 'details', address(t));
    if (request !== historyRequest) return;
    reports = data.history || [];
    $('history').replaceChildren(...reports.map(r =>
      new Option((r.restore ? 'Restore · ' : 'Backup · ') + date(r.started), r.id)));
    if (!reports.length) return;
    $('history').hidden = false;
    $('history').value = reports[0].id;
    showResult();
  } catch (error) {
    if (request === historyRequest) $('result').replaceChildren(retryRow(error, () => loadHistory(t)));
  }
}

function summary(r) {
  const node = el('div', null, { class: 'summary' });
  const label = r.stopped ? 'Stopped' : r.failed ? 'Failed' : 'Completed';
  node.append(el('ui-status', label, { variant: r.stopped ? 'caution' : r.failed ? 'danger' : 'positive' }));
  node.append(el('span', bytes(r.bytes)));
  node.append(el('small', date(r.finished)));
  const totals = el('div', null, { class: 'totals' });
  for (const [key, title] of [['added', 'Added'], ['updated', 'Updated'], ['skipped', 'Skipped'], ['failed', 'Failed']]) {
    const value = el('strong', r[key].toLocaleString());
    const cell = el('div');
    cell.append(value, el('small', title));
    totals.append(cell);
  }
  node.append(totals);
  return node;
}

async function showResult() {
  const request = ++detailsRequest;
  const task = selected();
  const r = reports.find(result => result.id === $('history').value);
  if (!r || !task) return;
  const dest = $('result');
  dest.replaceChildren(summary(r));
  if (r.message) dest.append(el('ui-banner', r.message, { variant: 'danger' }));
  if (r.recovery) dest.append(el('code', r.recovery));
  const rows = [el('section'), el('section')];
  try {
    for (let page = 0; page < r.pages; page++) {
      const out = await call(task.to.device, 'details', { ...address(task), run: r.id, page });
      if (request !== detailsRequest) return;
      for (const item of out.items || []) {
        const row = el('div', null, { class: 'issue' });
        row.append(el('code', item.path), el('small', item.reason));
        rows[item.skipped ? 1 : 0].append(row);
      }
    }
    for (const [i, list] of rows.entries()) {
      const shown = list.childElementCount;
      if (!shown) continue;
      const total = i ? r.skipped : r.failed;
      list.prepend(el('h3', i ? 'Skipped' : 'Failed'));
      if (total > shown) list.append(el('small', (total - shown).toLocaleString() + ' more'));
      dest.append(list);
    }
  } catch (error) {
    if (request === detailsRequest) dest.append(retryRow(error, showResult));
  }
}

let editor;
function showSchedule() {
  const value = $('frequency').value;
  $('time-field').hidden = !['daily', 'weekly'].includes(value);
  $('day-field').hidden = value !== 'weekly';
  $('zone').hidden = value === 'manual';
  $('zone').textContent = editor.zone;
}

function openEditor(task) {
  editor = { task, from: task?.from, to: task?.to, zone: task?.plan.zone || zone };
  $('editor').heading = task ? 'Edit backup' : 'New backup';
  $('name').value = task?.name || '';
  $('days').value = task?.days || 30;
  $('frequency').value = task?.plan.frequency || 'manual';
  $('time').value = task?.plan.at || '03:00';
  $('day').value = String(task?.plan.day ?? 1);
  showPlace('from', editor.from);
  showPlace('to', editor.to);
  showSchedule();
  errorBar('edit-error');
  $('save').disabled = false;
  $('editor').showModal();
}

$('frequency').onchange = showSchedule;
$('choose-from').onclick = () => pick('Source folder', editor.from, value => {
  editor.from = value;
  if (!$('name').value.trim()) {
    const sep = value.path.startsWith('/') ? '/' : '\\';
    $('name').value = value.path.split(sep).at(-1) || deviceName(value.device);
  }
  showPlace('from', value);
});
$('choose-to').onclick = () => pick('Backup folder', editor.to, value => {
  editor.to = value;
  showPlace('to', value);
}, editor.task?.to.device);

$('save').onclick = async () => {
  const state = editor;
  const config = {
    ...(state.task ? address(state.task) : {}),
    name: $('name').value.trim(), from: state.from, to: state.to, days: Number($('days').value),
    plan: { frequency: $('frequency').value, at: $('time-field').hidden ? '03:00' : $('time').value,
      day: Number($('day').value), zone: state.zone },
  };
  if (!config.name || !config.from || !config.to) return errorBar('edit-error', 'Enter a name and choose both folders.');
  if (!Number.isSafeInteger(config.days) || config.days < 1) return errorBar('edit-error', 'Enter a positive number of days.');
  if (!config.plan.at) return errorBar('edit-error', 'Choose a time.');
  $('save').disabled = true;
  try {
    const data = await call(config.to.device, 'save', { config });
    if (editor === state) $('editor').close();
    selection = data.id;
    refresh();
  } catch (error) {
    if (editor === state) {
      errorBar('edit-error', error, error.code ? () => $('save').click() : null);
      $('save').disabled = false;
    }
  }
};

function confirmDelete(t) {
  $('question').textContent = 'Delete “' + t.name + '”? All backup files and old versions will stay on ' +
    deviceName(t.to.device) + '.';
  errorBar('delete-error');
  $('delete').disabled = false;
  $('confirm').showModal();
  $('delete').onclick = async () => {
    $('delete').disabled = true;
    try {
      await call(t.to.device, 'delete', address(t));
      $('confirm').close();
      refresh();
    } catch (error) {
      errorBar('delete-error', error);
      $('delete').disabled = false;
    }
  };
}

async function control(op, t) {
  $(op).disabled = true;
  try {
    await call(t.to.device, op, address(t));
  } catch (error) {
    notice(error, () => control(op, t));
  } finally {
    $(op).disabled = false;
    refresh();
  }
}

$('new').onclick = $('create').onclick = () => openEditor();
$('menu').onclick = event => {
  const action = event.target.closest('ui-menu-item')?.value;
  if (action === 'edit') openEditor(selected());
  if (action === 'delete') confirmDelete(selected());
};
$('run').onclick = () => control('run', selected());
$('stop').onclick = () => control('stop', selected());
$('restore').onclick = () => openRestore(selected(), refresh);
$('history').onchange = showResult;
$('refresh').onclick = refresh;

$('new').disabled = $('create').disabled = true;
nodi.devices.subscribe(refresh);
nodi.window.subscribe(refresh);
await nodi.ready();
refresh();
