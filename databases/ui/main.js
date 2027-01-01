import { ErrorCode } from '/sdk/nodi.js';
import { $, el, box, nodi, devices, deviceName, hosts, target, call, read, message, error, issue, ask } from './sdk.js';
import { configure } from './connections.js';
import { tableTab } from './grid.js';
import { queryTab } from './query.js';

const tree = $('#tree'), tabs = $('ui-tabs'), panes = $('#panes');
const nodes = new Map(), children = new Map(), roots = new Map(), opened = new Map();
const loading = new Map(), failures = new Map(), fileNotices = new Map();
// Keep the requested file and whether to open its first table until the device answers.
const pendingFiles = new Map();
let sequence = 0, restoring = true, saveTimer, sessionWarning = false;
const rootId = r => JSON.stringify([r.device, r.id ?? null, r.file ?? null]);
const nodeId = r => JSON.stringify([r.device, r.id ?? null, r.file ?? null, r.catalog ?? null, r.schema ?? null, r.table ?? null]);
const current = () => nodes.get(tree.value) || opened.get(tabs.value)?.ref;
const context = ref => [deviceName(ref.device), ref.name, ref.catalog, ref.schema, ref.table].filter(Boolean).join('  /  ');

function remember() {
  if (restoring) return;
  clearTimeout(saveTimer);
  saveTimer = setTimeout(async () => {
    const items = [...opened.values()].map(({ ref, state }) => ({
      ...state, device: ref.device, kind: ref.kind, ...target(ref),
    }));
    try {
      await nodi.window.setSession({ items, active: [...opened.keys()].indexOf(tabs.value) });
      sessionWarning = false;
    } catch {
      if (!sessionWarning) error(issue('Could not keep all tabs in the window session. The limit is 256 KiB.'));
      sessionWarning = true;
    }
  }, 120);
}

function label(tab) {
  const { ref, state, item } = tab;
  const name = state.type === 'query' ? 'Query ' + tab.id : ref.table + (state.type === 'structure' ? ' · Structure' : '');
  item.textContent = (tab.dirty ? '● ' : '') + name;
  item.title = context(ref);
}
function activate(id) {
  tabs.value = id;
  for (const [key, tab] of opened) tab.pane.hidden = key !== id;
  $('#welcome').hidden = !!opened.size;
  updateActions();
  remember();
}
function add(type, ref, restored = {}, initialError) {
  if (!ref || !devices.has(ref.device)) return;
  if (type === 'query' && ref.file) { error(issue('This file was opened read-only. Save a connection to run SQL.')); return; }
  if (type !== 'query') {
    for (const tab of opened.values()) {
      if (tab.state.type === type && nodeId(tab.ref) === nodeId(ref)) { activate(tab.id); return; }
    }
  }
  const id = String(++sequence), item = el('ui-tab'), pane = box('pane');
  const state = { type, page: restored.page || 0, filters: restored.filters || [], sort: restored.sort || '',
    direction: restored.direction || 'asc', sql: restored.sql || '' };
  const tab = { id, ref, state, item, pane };
  item.value = id;
  item.setAttribute('closable', '');
  label(tab);
  opened.set(id, tab);
  tabs.append(item);
  panes.append(pane);
  activate(id);
  const workspace = { add, label, context, remember, saveFile };
  if (type === 'query') queryTab(tab, workspace);
  else tableTab(tab, workspace, initialError);
}
function closeTab(tab) {
  const order = [...opened.keys()], index = order.indexOf(tab.id);
  const next = tabs.value === tab.id ? order[index + 1] || order[index - 1] || '' : tabs.value;
  tab.close();
  opened.delete(tab.id);
  tab.item.remove();
  tab.pane.remove();
  activate(next);
}
tabs.addEventListener('change', () => activate(tabs.value));
tabs.addEventListener('close', ({ detail }) => {
  const tab = opened.get(detail.value);
  if (!tab) return;
  if (tab.dirty) ask('Discard unsaved changes to ' + tab.ref.table + '?', 'Discard', () => closeTab(tab));
  else closeTab(tab);
});
nodi.window.onClose(() => {
  if (![...opened.values()].some(tab => tab.dirty)) return true;
  ask('Discard all unsaved table changes and close?', 'Discard', () => {
    for (const tab of opened.values()) tab.close();
    nodi.window.remove();
  });
  return false;
});

function newQuery(ref) {
  if (ref) { add('query', ref); return; }
  const available = [...roots.values()].filter(r => !r.file);
  if (available.length === 1) add('query', available[0]);
  else if (!available.length) edit();
  else error(issue('Select a connection for the query.'));
}
tabs.addEventListener('add', () => newQuery(current()));
$('#sql').onclick = () => newQuery(current());

function display(parent, refs) {
  children.set(parent, refs);
  const term = $('#search').value.toLocaleLowerCase();
  const entries = [];
  for (const ref of refs) {
    const id = nodeId(ref);
    nodes.set(id, ref);
    if (ref.table && !ref.table.toLocaleLowerCase().includes(term)) continue;
    entries.push({
      id, text: ref.table ?? ref.schema ?? ref.catalog ?? ref.name,
      icon: ref.table ? (ref.view ? 'eye' : 'layout-grid') : ref.schema ? 'folder' : ref.catalog ? 'hard-drive' : ref.file ? 'file' : 'server',
      detail: ref.table ? (ref.view ? 'View' : '') : ref.catalog ? '' : deviceName(ref.device),
      expandable: !ref.table,
    });
  }
  tree.setChildren(parent, entries);
  if (parent == null) {
    tree.hidden = !entries.length;
    $('#empty').hidden = !!entries.length;
    $('#empty').textContent = 'No connections';
    updateActions();
  }
}
function showRoots() {
  display(null, [...roots.values()].sort((a, b) => a.name.localeCompare(b.name)));
}
function updateActions() {
  const ref = current();
  const active = opened.get(tabs.value)?.ref;
  const offer = ref?.file && (!active || rootId(active) !== rootId(ref));
  $('#save-file').hidden = !offer;
  $('#sql').hidden = $('#actions').hidden = !!offer;
  $('#sql').disabled = $('#actions').disabled = !ref || !!ref.file;
}
function branch(id, force = false, onFailure) {
  if (loading.has(id)) return loading.get(id);
  if (!force && children.has(id)) return Promise.resolve(children.get(id));
  const ref = nodes.get(id);
  if (!ref) return Promise.resolve([]);
  const level = ref.schema ? 'objects' : ref.catalog ? 'schemas' : 'databases';
  const all = [];
  const task = read(ref.device, 'browse', { ...target(ref), level }, msg => {
    if (typeof msg.name !== 'string') return;
    const child = { ...ref };
    if (level === 'objects') { child.table = msg.name; child.view = msg.kind === 'view'; }
    if (level === 'schemas') child.schema = msg.name;
    if (level === 'databases') child.catalog = msg.name;
    all.push(child);
    if (all.length % 500 === 0) display(id, all.slice());
  }).then(() => {
    display(id, all);
    return all;
  }).catch(e => {
    onFailure?.(e);
    if (!children.has(id)) tree.setError(id, message(e));
    else if (!onFailure) error(e, () => branch(id, true));
    return [];
  }).finally(() => loading.delete(id));
  loading.set(id, task);
  return task;
}
tree.addEventListener('change', updateActions);
tree.addEventListener('expand', ({ detail }) => { if (!detail.loaded) branch(detail.id); });
tree.addEventListener('open', ({ detail }) => {
  const ref = nodes.get(detail.id);
  if (ref?.table) add('rows', ref);
});
$('#search').oninput = () => {
  for (const [id, refs] of children) if (nodes.get(id)?.schema) display(id, refs);
};

const savingFiles = new Set();
async function saveFile(ref) {
  if (!ref?.file || !devices.has(ref.device)) return;
  const key = rootId(ref);
  if (savingFiles.has(key)) return;
  savingFiles.add(key);
  try {
    const profile = { kind: 'sqlite', path: ref.file, name: ref.name };
    const existing = [...roots.values()].find(r => r.device === ref.device && r.kind === 'sqlite' && r.path === ref.file);
    const saved = existing || { ...await call(ref.device, 'store', { profile }), device: ref.device };
    const linked = [...opened.values()].filter(tab => rootId(tab.ref) === key);
    const active = opened.get(tabs.value);
    forget(ref);
    roots.set(rootId(saved), saved);
    showRoots();
    tree.value = nodeId(saved);
    updateActions();
    // Reopen the active table last, preserving its filters and page.
    linked.sort((a, b) => Number(a === active) - Number(b === active));
    for (const tab of linked) {
      const { catalog, schema, table, view } = tab.ref;
      closeTab(tab);
      add(tab.state.type, { ...saved, catalog, schema, table, view }, tab.state);
    }
    if (!linked.length) {
      if (ref.table) add('rows', { ...saved, catalog: ref.catalog, schema: ref.schema, table: ref.table, view: ref.view });
      else add('query', saved);
    }
    await showFile(saved, false);
  } catch (e) { error(e, () => saveFile(ref)); }
  finally { savingFiles.delete(key); }
}
$('#save-file').onclick = () => saveFile(current());

function edit(ref) {
  const old = ref && roots.get(rootId(ref));
  if (old && [...opened.values()].some(t => rootId(t.ref) === rootId(old) && t.dirty)) {
    error(issue('Save or undo changes before editing this connection.')); return;
  }
  configure(old, saved => {
    if (old) {
      for (const tab of opened.values()) {
        if (rootId(tab.ref) !== rootId(old)) continue;
        if (tab.state.type === 'query') {
          tab.close();
          tab.ref = { ...saved };
          tab.pane.replaceChildren();
          queryTab(tab, { context, remember });
          label(tab);
        } else closeTab(tab);
      }
      forget(old);
    }
    roots.set(rootId(saved), saved);
    showRoots();
    tree.value = nodeId(saved);
    updateActions();
    remember();
  });
}
function forget(ref) {
  roots.delete(rootId(ref));
  for (const [id, node] of nodes) {
    if (rootId(node) === rootId(ref)) { nodes.delete(id); children.delete(id); }
  }
  showRoots();
}
async function action(name, ref) {
  if (!ref) return;
  if (name === 'sql') newQuery(ref);
  if (name === 'rows' || name === 'structure') add(name, ref);
  if (name === 'refresh') branch(nodeId(ref), true);
  if (ref.file) return;
  if (name === 'edit') edit(ref);
  if (name === 'remove') {
    const linked = [...opened.values()].filter(tab => rootId(tab.ref) === rootId(ref));
    if (linked.some(t => t.dirty)) { error(issue('Save or undo changes before removing this connection.')); return; }
    try {
      await call(ref.device, 'remove', { id: ref.id });
      linked.forEach(closeTab);
      forget(ref);
    } catch (e) { error(e, () => action(name, ref)); }
  }
}
$('#actions').addEventListener('click', event => {
  const item = event.target.closest('ui-menu-item');
  if (item) action(item.value, current());
});
tree.addEventListener('menu', async ({ detail: { id, x, y } }) => {
  const ref = nodes.get(id);
  const items = [];
  if (ref?.table) items.push({ id: 'rows', label: 'Open data' }, { id: 'structure', label: 'Structure' });
  else if (ref) items.push({ id: 'refresh', label: 'Refresh' });
  if (ref && !ref.file) items.push({ id: 'sql', label: 'New query' },
    { id: 'edit', label: 'Edit connection…' }, { id: 'remove', label: 'Remove connection', danger: true });
  if (!ref) items.push({ id: 'create', label: 'New connection…' });
  const choice = await nodi.menu.open({ x, y, items });
  if (choice === 'create') edit();
  else if (choice) action(choice, ref);
});
$('#create').onclick = $('#start').onclick = () => edit();

let loginNotice;
const needsLogin = e => [ErrorCode.DENIED, ErrorCode.CANCELED].includes(e?.code);
const unreachable = e => [ErrorCode.UNAVAILABLE, ErrorCode.TIMEOUT].includes(e?.code);

function showAvailability() {
  const offline = [...devices.values()].filter(d => !d.online || unreachable(failures.get(d.id)));
  const line = $('#offline');
  line.hidden = !offline.length;
  line.textContent = line.title = offline.length ? 'Offline: ' + offline.map(d => d.name).join(', ') + '.' : '';
  if (![...failures.values()].some(needsLogin)) {
    loginNotice?.close();
  } else if (!loginNotice) {
    loginNotice = nodi.notices.show({
      kind: 'error', text: 'Sign in as admin to load remote connections and files.',
      actions: [{ label: 'Admin login', run: () => refreshAll() }],
      onClose() { loginNotice = null; },
    });
  }
}

function loadFailed(device, e, retry = () => refresh(device)) {
  failures.set(device, e);
  showAvailability();
  if (needsLogin(e)) return;
  const files = [...pendingFiles.keys()].filter(ref => ref.device === device);
  if (files.length) {
    fileNotices.get(device)?.close();
    const names = files.map(ref => ref.name).join(', ');
    const notice = nodi.notices.show({
      kind: 'error', text: deviceName(device) + ' · ' + names + ' · ' + message(e),
      actions: [{ label: 'Try again', run: () => refresh(device) }],
      onClose() { fileNotices.delete(device); },
    });
    fileNotices.set(device, notice);
  } else if (!unreachable(e) && ![ErrorCode.SYSTEM_ACCESS_OFF, ErrorCode.NOT_FOUND].includes(e.code)) {
    error(issue(deviceName(device) + ' · ' + message(e)), retry);
  }
}

async function refresh(device, prompt = true) {
  const incoming = [];
  fileNotices.get(device)?.close();
  try {
    if (!devices.get(device)?.online) throw { code: ErrorCode.UNAVAILABLE };
    let page = 0;
    do {
      const result = await call(device, 'connections', { page }, prompt);
      for (const p of result.items) incoming.push({ ...p, device });
      page = result.next;
    } while (page);
  } catch (e) {
    if (devices.has(device)) loadFailed(device, e);
    return;
  }
  if (!devices.has(device)) return;
  failures.delete(device);
  showAvailability();
  for (const [key, r] of roots) if (!r.file && device === r.device) roots.delete(key);
  for (const ref of incoming) roots.set(rootId(ref), ref);
  showRoots();
  for (const tab of opened.values()) if (tab.ref.device === device) tab.resume?.();
  const files = [...pendingFiles.keys()].filter(ref => ref.device === device);
  await Promise.all(files.map(async ref => {
    const autoOpen = pendingFiles.get(ref);
    pendingFiles.delete(ref);
    if (roots.has(rootId(ref))) await showFile(ref, autoOpen);
  }));
}

async function refreshAll(shouldPrompt = () => true) {
  await Promise.all(hosts().map(([id]) => refresh(id, shouldPrompt(id))));
  showRoots();
}
$('#refresh').onclick = async () => {
  await refreshAll();
  for (const id of tree.expanded) {
    const device = nodes.get(id)?.device;
    if (device && !failures.has(device)) {
      await branch(id, true, e => loadFailed(device, e, () => branch(id, true)));
    }
  }
};
async function showFile(ref, autoOpen) {
  let parent = ref;
  for (let i = 0; i < 3; i++) {
    const id = nodeId(parent);
    const reading = branch(id, false, ref.file ? e => {
      children.delete(id);
      pendingFiles.set(ref, autoOpen);
      loadFailed(ref.device, e);
    } : undefined);
    tree.expand(id);
    const entries = await reading;
    if (!entries.length) {
      if (ref.file && !pendingFiles.has(ref) && children.has(id)) error(issue(ref.name + ' has no tables.'));
      return;
    }
    parent = entries[0];
  }
  if (autoOpen) {
    tree.value = nodeId(parent);
    add('rows', parent);
  }
}
function knownDevices(list) {
  devices.clear();
  for (const d of list) devices.set(d.id, d);
  for (const id of failures.keys()) {
    if (!devices.has(id)) failures.delete(id);
    else if (!devices.get(id).online) failures.set(id, { code: ErrorCode.UNAVAILABLE });
  }
  showAvailability();
}
function openFiles(autoOpen) {
  const files = nodi.window.params?.open;
  if (!Array.isArray(files)) return;
  for (const f of files) {
    if (!f || typeof f.device !== 'string' || typeof f.path !== 'string' || !devices.has(f.device)) continue;
    if (!/^(?:\/(?![\\/]|\?\?[\\/])|[a-z]:[\\/])/i.test(f.path) || f.path.includes('\0') ||
        f.path.split(/[\\/]/).some(part => part === '.' || part === '..')) continue;
    const ref = { device: f.device, file: f.path, name: f.path.split(/[\\/]/).pop(), kind: 'sqlite' };
    pendingFiles.set(ref, autoOpen);
    roots.set(rootId(ref), ref);
  }
}
async function start() {
  knownDevices(await nodi.devices.list());
  nodi.devices.subscribe(list => {
    const joined = list.filter(d => d.online && !devices.get(d.id)?.online);
    knownDevices(list);
    for (const d of joined) refresh(d.id, false);
    for (const [id, ref] of roots) if (!devices.has(ref.device)) roots.delete(id);
    showRoots();
  });
  const session = await nodi.window.getSession();
  const fresh = !Array.isArray(session?.items);
  openFiles(fresh || !session.items.length);
  showRoots();
  if (pendingFiles.size) {
    tree.value = nodeId(pendingFiles.keys().next().value);
    updateActions();
  }
  // Only files handed to a new window count as a user choice during startup.
  const requested = new Set([...pendingFiles.keys()].map(ref => ref.device));
  await refreshAll(id => fresh && requested.has(id));
  if (!fresh) {
    for (const item of session.items) {
      if (!item || !devices.has(item.device) || !['rows', 'structure', 'query'].includes(item.type)) continue;
      const root = roots.get(rootId(item));
      if (!root && (item.file || !item.id)) continue;
      const ref = { ...(root || { id: item.id, device: item.device, kind: item.kind, name: 'Connection' }),
        catalog: item.catalog, schema: item.schema, table: item.table };
      if (ref.file && item.type === 'query') continue;
      add(item.type, ref, item, failures.get(item.device));
    }
    if (opened.size) {
      activate([...opened.keys()][session.active] || tabs.value);
      const active = opened.get(tabs.value)?.ref;
      if (active) {
        tree.value = nodeId(roots.get(rootId(active)) || active);
        updateActions();
      }
    }
  }
  restoring = false;
  remember();
}
async function initialize() {
  try { await start(); }
  catch (e) { error(e, initialize); }
}
await nodi.ready();
initialize();
