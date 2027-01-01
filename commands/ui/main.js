import { connect } from '/sdk/nodi.js';
import { createLibrary, expand, newKey, parameters } from './commands.js';
import { createDevices } from './devices.js';
import { createResults } from './results.js';

const byId = id => document.getElementById(id);
const nodi = await connect();
const library = createLibrary(nodi, sync);
const devices = createDevices(nodi, choose, refreshRun);
const results = createResults(nodi, repeat, refreshRun);
const remembered = new Map();
const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
const nav = byId('library');
const search = byId('search');
const editor = byId('editor');
const dialog = byId('parameters');
let selected = null;
let editing = null;
let review = null;
let loading = true;
let targets = [];

function commands() {
  const query = search.value.trim().toLowerCase();
  return [...library.items].filter(([, item]) =>
    [item.name, item.group, item.description, item.text].some(s => s.toLowerCase().includes(query))
  ).sort(([, a], [, b]) => {
    if (a.group !== b.group) return collator.compare(a.group, b.group) || a.group.localeCompare(b.group);
    return collator.compare(a.name, b.name);
  });
}

function renderList() {
  const focused = document.activeElement?.closest('ui-nav-item')?.value;
  const fragment = document.createDocumentFragment();
  let previous;
  let restore;
  for (const [key, item] of commands()) {
    if (previous !== item.group) {
      const heading = document.createElement('h3');
      heading.textContent = item.group || 'Ungrouped';
      fragment.append(heading);
      previous = item.group;
    }
    const row = document.createElement('ui-nav-item');
    row.value = key;
    row.title = item.name;
    row.textContent = item.name;
    if (key === focused) restore = row;
    fragment.append(row);
  }
  nav.replaceChildren(fragment);
  nav.value = selected?.key || '';
  byId('no-match').hidden = !library.items.size || Boolean(nav.childElementCount);
  if (restore) nodi.window.focus(restore);
}

function select(key) {
  const item = library.items.get(key);
  selected = item ? { key, item } : null;
  nav.value = selected?.key || '';
  byId('command').hidden = !selected;
  byId('empty').hidden = Boolean(selected);
  byId('empty-title').textContent = loading ? 'Loading commands…'
    : library.items.size ? 'Select a command' : 'No commands yet';
  byId('create').hidden = loading || Boolean(library.items.size);
  if (item) {
    byId('title').textContent = item.name;
    byId('description').textContent = item.description;
    byId('description').hidden = !item.description;
    byId('script').textContent = item.text;
  }
  document.querySelector('main').scrollTop = 0;
  refreshRun();
}

// Never replace the script or its targets under a live Run button.
function stale(entry) {
  return entry && library.items.get(entry.key) !== entry.item;
}

function sync() {
  renderList();
  if (!selected || !library.items.has(selected.key)) select(null);
  else refreshRun();
}

function showSaved(key, item) {
  library.save(key, item);
  search.value = '';
  renderList();
  select(key);
  nav.querySelector('[value="' + key + '"]')?.scrollIntoView({ block: 'nearest' });
}

function remove(entry) {
  if (stale(entry)) return;
  library.save(entry.key, undefined);
  sync();
  const notice = nodi.notices.show({
    kind: 'done', text: 'Removed ' + entry.item.name + ' from the list.',
    actions: [{ label: 'Undo', run() {
      notice.close();
      if (!library.items.has(entry.key)) showSaved(entry.key, entry.item);
    } }],
  });
}

function edit(entry, duplicate = false) {
  const item = entry?.item;
  editing = duplicate ? null : entry;
  editor.setAttribute('heading', duplicate ? 'Duplicate command' : editing ? 'Edit command' : 'New command');
  byId('name').value = duplicate ? item.name + ' copy' : item?.name || '';
  byId('group').value = item?.group || '';
  byId('text').value = item?.text || '';
  byId('note').value = item?.description || '';
  byId('editor-error').hidden = true;
  editor.showModal();
}

byId('editor-form').addEventListener('submit', event => {
  event.preventDefault();
  const name = byId('name').value.trim();
  const text = byId('text').value;
  const error = byId('editor-error');
  if (!name || !text.trim() || text.includes('\0') || stale(editing)) {
    error.hidden = false;
    error.textContent = stale(editing) ? 'The saved command changed. Reopen it to edit the latest version.'
      : !name ? 'Enter a name.' : !text.trim() ? 'Enter a command.' : 'Remove the null character.';
    return;
  }
  const key = editing?.key || newKey();
  const item = {
    name, text, group: byId('group').value.trim(), description: byId('note').value.trim(),
    devices: editing?.item.devices || [],
  };
  editor.close();
  showSaved(key, item);
});

byId('discard').addEventListener('click', () => editor.close());
byId('create').addEventListener('click', () => edit(null));
byId('new').addEventListener('click', () => edit(null));
byId('edit').addEventListener('click', () => edit(selected));
byId('review').addEventListener('click', () => select(selected.key));
search.addEventListener('input', renderList);
nav.addEventListener('change', () => select(nav.value));

function action(value, entry) {
  if (!entry || stale(entry)) return;
  if (value === 'edit') edit(entry);
  if (value === 'duplicate') edit(entry, true);
  if (value === 'delete') remove(entry);
}

byId('more').addEventListener('click', event => {
  action(event.target.closest('ui-menu-item')?.value, selected);
});

nav.addEventListener('contextmenu', async event => {
  const row = event.target.closest('ui-nav-item');
  if (!event.isTrusted || !row) return;
  event.preventDefault();
  const entry = { key: row.value, item: library.items.get(row.value) };
  const rect = row.getBoundingClientRect();
  const choice = await nodi.menu.open({
    x: event.button === 2 ? event.clientX : rect.left,
    y: event.button === 2 ? event.clientY : rect.bottom,
    items: [
      { id: 'edit', label: 'Edit…' },
      { id: 'duplicate', label: 'Duplicate…' },
      { separator: true },
      { id: 'delete', label: 'Delete', danger: true },
    ],
  }).catch(() => null);
  action(choice, entry);
});

function choose(id, checked) {
  if (!selected || stale(selected)) return;
  const ids = new Set(selected.item.devices);
  if (checked) ids.add(id);
  else ids.delete(id);
  const item = { ...selected.item, devices: [...ids] };
  library.save(selected.key, item);
  selected = { key: selected.key, item };
  refreshRun();
}

function targetLabel(list) {
  return list.length ? 'Run on ' + list.map(device => device.name).join(', ') : 'Select a device';
}

function blocked(list) {
  if (list.some(device => !device?.online)) return 'A selected device is offline.';
  if (list.some(device => results.active.has(device.id))) return 'A command is already running on a selected device.';
  const failed = list.find(device => device.error);
  if (failed) return failed.name + ' · ' + failed.error;
  if (list.some(device => !device.os)) return 'Checking system…';
  return '';
}

function refreshRun() {
  if (selected) {
    const locked = stale(selected);
    byId('changed').hidden = !locked;
    byId('edit').disabled = locked;
    byId('more').disabled = locked;
    targets = devices.show(selected.item.devices, locked);
    const problem = blocked(targets);
    byId('targets').textContent = targetLabel(targets) + (problem ? ' · ' + problem : '');
    byId('run').disabled = locked || !targets.length || Boolean(problem);
  }
  if (review) preview();
}

function preview() {
  const script = expand(review.item.text, review.values);
  const list = review.ids.map(id => devices.get(id));
  const problem = blocked(list) || (script === null ? 'The command is too long.'
    : !script.trim() ? 'Enter a parameter value.' : '');
  byId('preview').textContent = script ?? '';
  byId('run-error').hidden = !problem;
  byId('problem').textContent = problem;
  byId('retry-info').hidden = !list.some(device => device?.error);
  if (list.every(Boolean)) byId('dialog-targets').textContent = targetLabel(list);
  byId('confirm').disabled = Boolean(problem);
  return { script, list };
}

function askParameters(entry, values, list) {
  review = { ...entry, values, ids: list.map(device => device.id) };
  const inputs = byId('inputs');
  inputs.replaceChildren();
  for (const [name, value] of values) {
    const field = document.createElement('ui-field');
    field.label = name;
    const input = document.createElement('ui-input');
    input.setAttribute('spellcheck', 'false');
    input.value = value;
    input.addEventListener('input', () => {
      values.set(name, input.value);
      remembered.set(entry.key, values);
      preview();
    });
    field.append(input);
    inputs.append(field);
  }
  inputs.hidden = byId('hint').hidden = !values.size;
  preview();
  dialog.showModal();
}

function repeat(entry, values, id) {
  const device = devices.get(id, true);
  if (!device?.online) {
    nodi.notices.show({ kind: 'error', text: 'This device is offline.' });
    return;
  }
  if (values.size || blocked([device])) askParameters(entry, new Map(values), [device]);
  else results.start(entry, values, entry.item.text, [device]);
}

byId('run').addEventListener('click', event => {
  if (!event.isTrusted || !selected || stale(selected) || !targets.length || blocked(targets)) return;
  const values = parameters(selected.item.text, remembered.get(selected.key));
  if (values.size) askParameters(selected, values, targets);
  else results.start(selected, values, selected.item.text, targets);
});

byId('retry-info').addEventListener('click', () => {
  for (const id of review.ids) devices.get(id, true);
  preview();
});

byId('confirm').addEventListener('click', event => {
  if (!event.isTrusted || !review || !dialog.open) return;
  const { script, list } = preview();
  if (byId('confirm').disabled) return;
  const { key, item, values } = review;
  remembered.set(key, values);
  results.start({ key, item }, values, script, list);
  dialog.close();
});
byId('cancel').addEventListener('click', () => dialog.close());
dialog.addEventListener('close', () => { review = null; });

const closing = byId('closing');
nodi.window.onClose(() => {
  if (!results.active.size) return true;
  if (!closing.open) closing.showModal();
  return false;
});
byId('keep').addEventListener('click', () => closing.close());
byId('close').addEventListener('click', () => {
  results.stop();
  void nodi.window.remove();
});

async function load() {
  try {
    await library.load();
  } catch {
    const notice = nodi.notices.show({
      kind: 'error', text: 'Could not load saved commands.',
      actions: [{ label: 'Try again', run() { notice.close(); void load(); } }],
    });
  }
  loading = false;
  renderList();
  select(selected?.key ?? commands()[0]?.[0]);
}

void devices.load();
void load();
await nodi.ready();
