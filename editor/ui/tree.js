import {
  $, nodi, files, list, write, nameOf, parent, join, validName, validPath, explain, report, question,
} from './files.js';
import { openFile, busyBelow, renamed, removed, remember } from './tabs.js';

const tree = $('ui-tree');
const empty = $('#tree-state');
const key = device => 'folder.' + device;
let current;
let editing = false;
const pending = new Map();

export async function lastFolder(device) {
  const saved = await nodi.data.get(key(device)).catch(() => null);
  if (!validPath(saved?.path)) return null;
  return {
    path: saved.path,
    expanded: Array.isArray(saved.expanded) ?
      saved.expanded.filter(id => validPath(id) && id.startsWith(join(saved.path, ''))) : [],
  };
}

async function persist() {
  const folder = current;
  if (!folder?.layers.has(null) || folder.restoring) return;
  const { device, path } = folder;
  const value = { path, expanded: tree.expanded };
  const snapshot = JSON.stringify(value);
  if (snapshot === folder.persisted) return;
  folder.persisted = snapshot;
  if (pending.has(device)) {
    pending.set(device, value);
    return;
  }
  pending.set(device, value);
  while (pending.get(device)) {
    const next = pending.get(device);
    pending.set(device, null);
    await nodi.data.set(key(device), next).catch(() => {});
  }
  pending.delete(device);
}

function state(message, retry = false) {
  $('#tree-message').textContent = message;
  $('#retry').hidden = !retry;
  empty.hidden = !message;
  tree.hidden = !!message;
}

function render(id) {
  const items = current.layers.get(id) || [];
  tree.setChildren(id, items);
  if (id === null) state(items.length ? '' : 'Empty folder');
}

function rootId(path) {
  return path === current.path ? null : path;
}

async function load(id, refresh = false) {
  const folder = current;
  if (!folder) return false;
  if (!refresh && folder.requests.has(id)) return folder.requests.get(id);
  const { device, path, controller } = folder;
  if (!folder.layers.has(null)) state('Opening folder…');
  const promise = list(device, id ?? path, controller.signal).then(items => {
    if (current !== folder || folder.requests.get(id) !== promise) return false;
    folder.layers.set(id, items);
    render(id);
    return true;
  }).catch(error => {
    if (current !== folder || folder.requests.get(id) !== promise) return false;
    if (folder.layers.has(id)) {
      report('Couldn’t refresh ' + nameOf(id ?? path) + '.', error, () => {
        if (current === folder) load(id, true);
      });
    } else if (id === null) {
      state(explain(error, 'Couldn’t open this folder.'), true);
    } else {
      tree.setError(id, explain(error, 'Couldn’t open this folder.') + ' Try again');
    }
    return false;
  }).finally(() => {
    if (folder.requests.get(id) === promise) folder.requests.delete(id);
  });
  folder.requests.set(id, promise);
  return promise;
}

export async function showFolder(device, path, expanded = [], selected) {
  current?.controller.abort();
  const folder = current = {
    device, path, controller: new AbortController(), layers: new Map(), requests: new Map(), restoring: true,
  };
  $('#folder').textContent = nameOf(path);
  $('#folder').title = path;
  $('#path').value = path;
  $('#up').disabled = parent(path) === path;
  tree.setChildren(null, []);
  remember({ device, path });
  if (await load(null)) {
    if (selected) tree.value = selected;
    for (const id of expanded) {
      if (folder !== current) return;
      const owner = rootId(parent(id));
      if (!folder.layers.get(owner)?.some(item => item.id === id && item.expandable)) continue;
      tree.expand(id);
      await load(id);
    }
  }
  if (folder !== current) return;
  folder.restoring = false;
  persist();
}

export async function refresh() {
  const folder = current;
  if (!folder || folder.restoring || editing || menuOpen) return;
  if (!(await load(null, true)) || folder !== current) return;
  for (const id of tree.expanded) {
    if (folder !== current || editing) return;
    if (tree.expanded.includes(id)) await load(id, true);
  }
  if (folder === current) persist();
}

function row(id) {
  if (!id || !current) return null;
  return current.layers.get(rootId(parent(id)))?.find(item => item.id === id);
}

function editProblem(error, action, retry) {
  report('Couldn’t ' + action + '.', error, retry, 'Check the name and your permissions.');
}

export async function edit(action, id = tree.value) {
  const folder = current;
  if (!folder || editing || !folder.layers.has(null)) return;
  const item = row(id);
  const rename = action === 'rename';
  if (rename && !item) return;
  const owner = !item ? null : !rename && item.expandable ? id : rootId(parent(id));
  const destination = owner ?? folder.path;
  const { device } = folder;
  const isFolder = action === 'folder';
  const temp = 'new-entry';
  const retry = () => {
    if (folder === current) edit(action, id);
  };
  editing = true;
  try {
    if (owner !== null && !rename) {
      tree.expand(owner);
      if (!folder.layers.has(owner) && !(await load(owner))) return;
    }
    if (current !== folder || !nodi.window.selected || !document.hasFocus()) return;
    if (!rename) {
      state('');
      tree.setChildren(owner, [
        { id: temp, text: '', icon: isFolder ? 'folder' : 'file', expandable: false },
        ...folder.layers.get(owner),
      ]);
      tree.value = temp;
    }
    const dot = item?.text.lastIndexOf('.');
    const name = await tree.edit(rename ? id : temp,
      rename && !item.expandable && dot > 0 ? { selectionEnd: dot } : {});
    if (folder !== current) return;
    if (!rename) render(owner);
    if (!name) return;
    if (!nodi.window.selected || !document.hasFocus()) return;
    const to = join(destination, name);
    if (!validName(name) || !validPath(to)) {
      nodi.notices.show({ kind: 'error', text: 'Enter a single file or folder name.' });
      return;
    }
    if (rename) {
      if (busyBelow(device, id)) {
        nodi.notices.show({ kind: 'error', text: 'Finish saving or closing this file first.' });
        return;
      }
      await files(device, 'rename', { path: id, to });
      renamed(device, id, to);
    } else if (isFolder) {
      await files(device, 'mkdir', { path: to });
    } else {
      const result = await write({ device, path: to }, '', null);
      if ('conflict' in result) {
        nodi.notices.show({ kind: 'error', text: 'A file with this name already exists.' });
        return;
      }
    }
    if (folder !== current) return;
    await load(owner, true);
    if (folder !== current) return;
    tree.value = to;
    persist();
    if (action === 'file') openFile({ device, path: to });
  } catch (error) {
    editProblem(error, rename ? 'rename ' + item.text : isFolder ? 'create the folder' : 'create the file', retry);
  } finally {
    editing = false;
  }
}

function remove(id) {
  const item = row(id);
  if (!item) return;
  const folder = current;
  const { device } = folder;
  async function confirm() {
    if (folder !== current) return;
    if (busyBelow(device, id)) {
      nodi.notices.show({ kind: 'error', text: 'Finish saving or closing this file first.' });
      return;
    }
    try {
      await files(device, 'remove', { path: id });
      removed({ device, path: id });
      if (folder === current) {
        await load(rootId(parent(id)), true);
        persist();
      }
    } catch (error) {
      report('Couldn’t delete ' + item.text + '.', error,
        () => { if (folder === current) remove(id); },
        item.expandable ? 'Only empty folders can be deleted. Check your permissions.' : undefined);
    }
  }
  question('Delete ' + item.text + '?', id, [{ label: 'Delete', variant: 'danger', run: confirm }]);
}

tree.addEventListener('expand', ({ detail }) => {
  if (!detail.loaded) load(detail.id, true);
  persist();
});
tree.addEventListener('collapse', persist);
tree.addEventListener('open', ({ detail }) => {
  if (row(detail.id)) openFile({ device: current.device, path: detail.id });
});
tree.addEventListener('keydown', event => {
  if (editing || !tree.value || event.repeat || !['Delete', 'F2'].includes(event.key)) return;
  event.preventDefault();
  if (event.key === 'Delete') remove(tree.value);
  else edit('rename');
});

let menuOpen = false;
export function bindMenu(navigate) {
  tree.addEventListener('menu', async ({ detail: { id, x, y } }) => {
    const folder = current;
    const item = row(id);
    const items = [
      { id: 'file', label: 'New file' },
      { id: 'folder', label: 'New folder' },
    ];
    if (item?.expandable) items.push({ id: 'open', label: 'Open as root folder' });
    if (item) items.push(
      { separator: true },
      { id: 'rename', label: 'Rename', shortcut: 'F2' },
      { id: 'delete', label: 'Delete', shortcut: 'Delete', danger: true },
    );
    menuOpen = true;
    const choice = await nodi.menu.open({ x, y, items }).catch(() => null);
    menuOpen = false;
    if (!choice || current !== folder) return;
    if (choice === 'open') navigate(folder.device, id);
    else if (choice === 'delete') remove(id);
    else edit(choice, id);
  });
}

$('#retry').addEventListener('click', refresh);
$('#new-file').addEventListener('click', () => edit('file'));
$('#new-folder').addEventListener('click', () => edit('folder'));
