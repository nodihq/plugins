import { $, ErrorCode, nodi, call, connectionErrors, describe, deviceOption, element, files, join, report, time } from './common.js';

export let selected;
export const folders = new Map();
let devices = [], version, folder, request = 0, entries = [], listResult;
let disposeDrag = [], playing, generation = 0, dragging = false;
const audio = new Audio();
const rows = $('files');
const byName = new Map();

function stop() {
  ++generation;
  audio.pause();
  audio.removeAttribute('src');
  audio.load();
  if (playing) setIcon(playing.name, false);
  playing = undefined;
}
function setIcon(name, active) {
  const button = byName.get(name);
  if (!button) return;
  button.setAttribute('aria-label', (active ? 'Stop ' : 'Play ') + name);
  button.firstChild.setAttribute('name', active ? 'square' : 'play');
}
audio.addEventListener('ended', stop);
audio.addEventListener('error', async () => {
  if (!playing) return;
  const { device, path } = playing;
  stop();
  try {
    await files(device, 'stat', { path });
    report(new Error('This browser could not play the recording.'));
  } catch (error) {
    report(error.code === ErrorCode.NOT_FOUND ? new Error('The recording no longer exists.') : error, refresh);
  }
});
async function preview(file) {
  const same = playing?.path === file.path && playing.device === file.device;
  stop();
  if (same) return;
  const id = generation;
  try {
    const url = await nodi.files.url({ device: file.device, path: file.path });
    if (generation !== id) return;
    playing = file;
    setIcon(file.name, true);
    audio.src = url;
    await audio.play();
  } catch (error) {
    if (id !== generation) return;
    stop();
    report(error, () => preview(file));
  }
}

export function libraryDevices(list, onList, preferred) {
  devices = list;
  listResult = onList;
  const selector = $('libraryDevice');
  selector.replaceChildren(...list.map(d => new Option(deviceOption(d) + (d.self || d.online ? '' : ' (Offline)'), d.id)));
  selector.disabled = list.length < 2;
  const next = [preferred, selected, list.find(d => d.online)?.id, list[0]?.id]
    .find(id => list.some(d => d.id === id));
  selector.value = next || '';
  if (selected !== next || !folder || !list.find(d => d.id === next)?.online) select(next, false);
}
function select(device, prompt = true) {
  selected = device;
  folder = null;
  entries = [];
  stop();
  refresh(false, prompt);
}
$('libraryDevice').addEventListener('change', e => select(e.target.value));
$('refresh').addEventListener('click', () => refresh());
$('more').addEventListener('click', () => refresh(true));

export function changed(device) {
  if (selected === device) refresh(false, false);
}
export async function refresh(more = false, prompt = true) {
  const id = ++request;
  if (!folder) {
    $('more').hidden = true;
    rows.replaceChildren(element('ui-empty', selected ? 'Loading…' : 'No devices available.'));
  }
  if (!selected) return;
  const device = devices.find(d => d.id === selected);
  if (!device?.online) {
    rows.replaceChildren(element('ui-empty', 'The device is offline.'));
    return;
  }
  try {
    const result = await call(selected, 'list', { offset: more ? entries.length : 0 }, { prompt });
    if (id !== request) return;
    folders.set(selected, result.folder);
    listResult(selected);
    if (dragging) return;
    if (more && version !== result.version) return refresh();
    if (folder && folder !== result.folder) stop();
    folder = result.folder;
    version = result.version;
    $('more').hidden = !result.more;
    entries = more ? entries.concat(result.entries) : result.entries;
    renderRows();
  } catch (error) {
    if (id !== request) return;
    const text = describe(error, device);
    rows.replaceChildren(element('ui-empty', text));
    $('more').hidden = true;
    if (connectionErrors.has(error.code)) listResult(selected, text);
    else report(error, refresh);
  }
}
function renderRows() {
  for (const dispose of disposeDrag) dispose();
  disposeDrag = [];
  byName.clear();
  rows.replaceChildren();
  if (!entries.length) rows.append(element('ui-empty', 'No recordings yet.'));
  for (const entry of entries) {
    const file = { ...entry, version, device: selected, path: join(folder, entry.name) };
    const row = element('div');
    row.className = file.active ? 'row active' : 'row';
    const button = element('ui-button');
    button.setAttribute('icon', '');
    button.append(element('ui-icon'));
    byName.set(file.name, button);
    setIcon(file.name, playing?.path === file.path);
    button.disabled = file.active;
    button.addEventListener('click', () => preview(file));
    const info = element('div');
    const name = element('div', file.name);
    name.className = 'name';
    name.title = file.name;
    const when = new Date(file.time).toLocaleString(undefined, { dateStyle: 'short', timeStyle: 'short' });
    const size = file.size >= 1048576 ? (file.size / 1048576).toFixed(1) + ' MB' : Math.ceil(file.size / 1024) + ' KB';
    // The list is not read again while recording, so a size would be stale.
    info.append(name, element('small', [when, ...(file.active ? ['Recording'] : [time(file.duration), size])].join(' · ')));
    row.append(button, info);
    row.addEventListener('contextmenu', e => context(e, file));
    rows.append(row);
    disposeDrag.push(nodi.drag.source(row, {
      onStart() {
        if (file.active || !devices.find(d => d.id === file.device)?.online) return null;
        dragging = true;
        const label = Array.from(file.name.replace(/[\p{C}\p{Zl}\p{Zp}]/gu, ' ')).slice(0, 95).join('').trim();
        return { type: 'files/entries', value: { device: file.device, paths: [file.path] },
          count: 1, label: label || 'Recording', movesIn: file.device };
      },
      onEnd({ action }) {
        dragging = false;
        if (action === 'move') checkMove(file);
        else changed(file.device);
      }
    }));
  }
}
async function checkMove(file) {
  for (const delay of [100, 400, 1000, 2000, 4000, 8000]) {
    await new Promise(resolve => setTimeout(resolve, delay));
    if (file.device !== selected || file.version !== version) return;
    try { await files(file.device, 'stat', { path: file.path }); }
    catch { break; }
  }
  changed(file.device);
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

async function context(event, file) {
  event.preventDefault();
  const { clientX: x, clientY: y } = event;
  try {
    const id = await nodi.menu.open({ x, y, items: [
      { id: 'save', label: 'Save a copy…', disabled: file.active },
      { id: 'rename', label: 'Rename…', disabled: file.active },
      { id: 'path', label: 'Copy path' },
      { id: 'download', label: 'Download', disabled: file.active },
      { separator: true },
      { id: 'delete', label: 'Delete…', danger: true, disabled: file.active }
    ] });
    if (id === 'save') chooseFolder(file);
    if (id === 'rename') rename(file);
    if (id === 'path') copyPath(file.path);
    if (id === 'download') nodi.files.download({ device: file.device, paths: [file.path] }).catch(downloadError);
    if (id === 'delete') remove(file);
  } catch (error) { report(error); }
}
function copyPath(path) {
  const selection = getSelection();
  const text = element('span', path);
  text.style.position = 'fixed';
  text.style.left = '-10000px';
  document.body.append(text);
  try {
    selection.selectAllChildren(text);
    if (!document.execCommand('copy')) throw new Error('Could not copy the path.');
    nodi.notices.show({ kind: 'done', text: 'Path copied.' });
  } finally { selection.removeAllRanges(); text.remove(); }
}
function remove(file) {
  const question = nodi.notices.show({ kind: 'question', text: 'Delete “' + file.name + '”?', actions: [
    { label: 'Cancel', run: () => question.close() },
    { label: 'Delete', variant: 'danger', run: async () => {
      question.close();
      if (playing?.path === file.path && playing.device === file.device) stop();
      try {
        await call(file.device, 'delete', { name: file.name, version: file.version });
        changed(file.device);
      } catch (error) { report(error, refresh); }
    } }
  ] });
}
const dialog = $('rename');
$('cancelRename').addEventListener('click', () => dialog.close());
function rename(file) {
  const ext = file.name.slice(file.name.lastIndexOf('.'));
  $('name').value = file.name.slice(0, -ext.length);
  $('nameField').error = '';
  dialog.showModal();
  $('name').select();
  $('renameForm').onsubmit = async e => {
    e.preventDefault();
    const to = $('name').value.trim() + ext;
    if (to === file.name) return dialog.close();
    if (to === ext) { $('nameField').error = 'Enter a name.'; return; }
    try {
      if (playing?.path === file.path && playing.device === file.device) stop();
      await call(file.device, 'rename', { name: file.name, to, version: file.version });
      dialog.close();
      changed(file.device);
    } catch (error) { $('nameField').error = describe(error); }
  };
}

const picker = $('picker'), tree = $('folders'), destination = $('destination');
let treeId = 0, paths, copying;
$('cancelPicker').addEventListener('click', () => picker.close());
destination.addEventListener('change', roots);
tree.addEventListener('change', () => {
  $('target').textContent = paths.get(tree.value) || '';
  $('save').disabled = !paths.has(tree.value);
});
tree.addEventListener('expand', ({ detail }) => {
  if (!detail.loaded) loadChildren(detail.id, treeId);
});
// Without a file this sets where the device keeps new recordings.
export function chooseFolder(file, device) {
  copying = file;
  picker.setAttribute('heading', file ? 'Save a copy' : 'Folder for new recordings');
  $('save').textContent = file ? 'Save' : 'Choose';
  destination.replaceChildren(...devices.filter(d => file || d.id === device).map(d => {
    const option = new Option(deviceOption(d) + (d.self || d.online ? '' : ' (Offline)'), d.id);
    option.disabled = !d.online;
    return option;
  }));
  destination.value = file ? devices.find(d => d.self)?.id : device;
  destination.disabled = !file;
  picker.showModal();
  roots();
}
function treeItem(path, text) {
  const id = String(paths.size + 1);
  paths.set(id, path);
  return { id, text, icon: 'folder', expandable: true };
}
async function roots() {
  const id = ++treeId;
  paths = new Map();
  $('target').textContent = '';
  $('save').disabled = true;
  $('pickError').hidden = true;
  tree.setChildren(null, []);
  try {
    const data = await files(destination.value, 'roots');
    if (id !== treeId) return;
    const roots = [...new Set([data.home, ...data.roots])].filter(p => typeof p === 'string');
    tree.setChildren(null, roots.map(path => treeItem(path, path)));
  } catch (error) { if (id === treeId) pickerError(error, roots); }
}
async function loadChildren(id, generation) {
  const path = paths.get(id), device = destination.value;
  const children = [];
  let after;
  try {
    for (;;) {
      const data = await files(device, 'list', after ? { path, after } : { path });
      if (generation !== treeId || !picker.open) return;
      for (const entry of data.entries) {
        if (entry.kind === 'dir' && typeof entry.name === 'string') {
          children.push(treeItem(join(path, entry.name), entry.name));
        }
      }
      tree.setChildren(id, children);
      if (!data.more || !data.entries.length) return;
      after = data.entries.at(-1).name;
    }
  } catch (error) { if (generation === treeId) tree.setError(id, describe(error)); }
}
function pickerError(error, retry) {
  const banner = $('pickError');
  banner.hidden = false;
  banner.textContent = describe(error);
  if (retry) {
    const button = element('ui-button', 'Try again');
    button.slot = 'actions';
    button.addEventListener('click', retry);
    banner.append(button);
  }
}
$('save').addEventListener('click', async () => {
  const device = destination.value, path = paths.get(tree.value);
  if (!path) return;
  $('save').disabled = true;
  try {
    if (!copying) {
      await call(device, 'folder', { path });
      picker.close();
      folders.set(device, path);
      listResult(device);
      changed(device);
      return;
    }
    const file = copying;
    const task = nodi.devices.copy({
      from: { device: file.device, paths: [file.path] }, to: { device, path }, replace: false
    });
    picker.close();
    const progress = nodi.notices.show({ kind: 'progress', text: 'Saving ' + file.name, progress: null });
    try {
      const copy = await task;
      progress.update({ actions: [{ label: 'Cancel', run: () => copy.cancel() }] });
      copy.onProgress(({ bytes, size }) => progress.update({ progress: size ? Math.min(1, bytes / size) : null }));
      const result = await copy.done;
      if (result.exists?.count || result.same) throw new Error('That recording already exists in this folder.');
      if (result.failed || result.skipped || !result.copied) throw new Error(result.items?.[0]?.message || 'Could not save a copy.');
      nodi.notices.show({ kind: 'done', text: 'Copy saved.' });
      changed(device);
    } catch (error) {
      if (error.code !== ErrorCode.CANCELED) report(error, () => chooseFolder(file));
    } finally { progress.close(); }
  } catch (error) { pickerError(error); }
  finally { $('save').disabled = false; }
});
