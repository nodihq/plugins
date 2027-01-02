import { connect, ErrorCode } from '/sdk/nodi.js';
import { createMap } from './treemap.js';

const DiskUsageError = Object.freeze({
  UNSUPPORTED: 'UNSUPPORTED',
  RELATIVE_PATH: 'RELATIVE_PATH',
  HOME_UNKNOWN: 'HOME_UNKNOWN',
  HOME_MISSING: 'HOME_MISSING',
  NOT_FOLDER: 'NOT_FOLDER',
});

const nodi = await connect();
const $ = id => document.getElementById(id);
const tree = $('tree');
const capability = 'plugin.nodihq.disk-usage';
const map = createMap(nodi, { select, menu, bytes });
const number = new Intl.NumberFormat('en', { maximumFractionDigits: 1 });
const date = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });
let device, devices = [], browsing, session, snapshot, deleting = false;
let entries = new Map(), layers = new Map(), selected, largestFile, pending;
let issueView, issueOffset, notice;

function bytes(size) {
  const order = Math.min(5, Math.floor(Math.log2(Math.max(1, size)) / 10));
  return number.format(size / 1024 ** order) + ' ' + ['B', 'KiB', 'MiB', 'GiB', 'TiB', 'PiB'][order];
}

function count(n) {
  return number.format(n) + (n === 1 ? ' file' : ' files');
}

function total(item) {
  return bytes(item.size) + ' · ' + count(item.files);
}

function join(path, name) {
  const slash = path.startsWith('/') ? '/' : '\\';
  return path + (path.endsWith(slash) ? '' : slash) + name;
}

function parent(path) {
  const slash = path.startsWith('/') ? '/' : '\\';
  const index = path.lastIndexOf(slash);
  if (index === path.length - 1) return '';
  return path.slice(0, index || 1) + (index === 2 && slash === '\\' ? slash : '');
}

function message(error) {
  if (devices.find(d => d.id === device)?.online === false) return 'This device is offline.';
  return ({
    [ErrorCode.UNAVAILABLE]: 'Could not connect to the device.',
    [ErrorCode.TIMEOUT]: 'The device took too long to respond.',
    [ErrorCode.DENIED]: 'Admin login required.',
    [ErrorCode.SYSTEM_ACCESS_OFF]: 'System access is off on this device.',
    [ErrorCode.LOGIN_REQUIRED]: error.message || 'Admin login required.',
    [ErrorCode.CANCELED]: 'The request was canceled.',
    [DiskUsageError.UNSUPPORTED]: 'Disk Usage isn’t supported on this system.',
    [ErrorCode.NOT_FOUND]: 'The file or folder is no longer available.',
    [DiskUsageError.RELATIVE_PATH]: 'Enter an absolute path or use ~/ for a folder under home.',
    [DiskUsageError.HOME_UNKNOWN]: 'The home folder for ~ is unavailable on this device.',
    [DiskUsageError.HOME_MISSING]: 'This path doesn’t exist in the home folder on this device.',
    [DiskUsageError.NOT_FOLDER]: 'Choose a folder to scan instead of a file.',
    [ErrorCode.INVALID_INPUT]: 'Choose a disk or folder that isn’t a link.',
    [ErrorCode.BUSY]: 'The device is busy.',
  })[error.code] || 'Could not access this location.';
}

function showError(error, retry, read = true) {
  const login = read && [ErrorCode.DENIED, ErrorCode.CANCELED].includes(error.code);
  notice?.close();
  notice = nodi.notices.show({
    kind: 'error', text: message(error),
    actions: retry ? [{ label: login ? 'Admin login' : 'Try again', run() { notice.close(); retry(); } }] : [],
  });
}

function row(name, icon, subtitle) {
  const item = document.createElement('ui-list-item');
  item.interactive = true;
  item.textContent = name;
  const glyph = document.createElement('ui-icon');
  glyph.name = icon;
  glyph.slot = 'icon';
  item.append(glyph);
  if (subtitle) item.append(detail(subtitle, 'subtitle'));
  return item;
}

function detail(text, slot = 'end') {
  const span = document.createElement('span');
  span.slot = slot;
  span.textContent = text;
  return span;
}

function controls() {
  const running = !$('scanning').hidden;
  $('scan').hidden = running;
  $('cancel').hidden = !running;
  $('device').disabled = deleting || !device;
  $('browse').disabled = deleting || running || !device;
  $('path').disabled = deleting || running || !device;
  $('scan').disabled = deleting || !device || !$('path').value;
}

function reset() {
  notice?.close();
  browsing?.abort();
  session?.abort();
  session?.connection?.close();
  session = snapshot = selected = largestFile = pending = null;
  if ($('confirm').open) $('confirm').close();
  if ($('problems').open) $('problems').close();
  entries.clear();
  layers.clear();
  tree.setChildren(null, []);
  $('files').replaceChildren();
  map([], null);
  $('space').hidden = $('scanning').hidden = $('results').hidden = true;
  $('picker').hidden = false;
  controls();
}

function updateDevices(list) {
  devices = list;
  const next = devices.find(d => d.id === device) || devices.find(d => d.self) ||
    devices.find(d => d.online) || devices[0];
  $('device').replaceChildren(...devices.map(d => new Option(d.name + (d.self ? ' (This device)' : d.online ? '' : ' (Offline)'), d.id)));
  $('device').value = next?.id || '';
  if (device !== next?.id || !next) changeDevice(false);
}

function changeDevice(prompt = true) {
  reset();
  device = $('device').value;
  $('path').value = '';
  controls();
  browse('', undefined, prompt);
}

function folderRow(path, name, icon, disk) {
  const item = row(name, icon, path !== name && icon === 'house' ? path : '');
  if (disk?.total && disk.available != null) {
    item.append(detail(bytes(disk.available) + ' free of ' + bytes(disk.total)));
  }
  item.title = path;
  item.addEventListener('click', () => browse(path));
  $('folders').append(item);
}

async function browse(path, after, prompt = true) {
  if (session) reset();
  notice?.close();
  browsing?.abort();
  const request = browsing = new AbortController();
  if (!after) {
    $('path').value = path;
    $('location').textContent = path || 'Disks & home';
    $('location').title = path;
    $('up').disabled = !path;
    $('roots').hidden = !path;
    $('folders').replaceChildren();
    $('browser').scrollTop = 0;
    controls();
  }
  $('more').hidden = true;
  const empty = $('pick-empty');
  empty.hidden = false;
  empty.textContent = device ? 'Loading…' : 'No devices available.';
  if (!device) return;
  try {
    const result = await nodi.devices.call({
      device, capability: 'system.files', version: 1, operation: path ? 'list' : 'roots', prompt,
      input: path ? (after ? { path, after } : { path }) : {}, signal: request.signal,
    });
    if (request.signal.aborted) return;
    if (!path) {
      const metrics = await nodi.devices.call({
        device, capability: 'system.metrics', version: 1, operation: 'read',
        input: {}, signal: request.signal, prompt: false,
      }).catch(() => ({}));
      if (request.signal.aborted) return;
      const disks = new Map();
      for (const root of result.roots) if (typeof root === 'string') disks.set(root, null);
      for (const disk of metrics.disks || []) {
        const path = /^[a-z]:$/i.test(disk.path) ? disk.path + '\\' : disk.path;
        disks.set(path, disk);
      }
      if (typeof result.home === 'string' && result.home) folderRow(result.home, 'Home', 'house');
      for (const [root, disk] of disks) folderRow(root, root, 'hard-drive', disk);
    } else {
      if (typeof result.path !== 'string') throw { code: ErrorCode.INVALID_INPUT };
      if (!after && $('path').value === path) {
        $('path').value = result.path;
        $('location').textContent = $('location').title = result.path;
      }
      for (const entry of result.entries) {
        if (entry.kind === 'dir' && typeof entry.name === 'string') {
          folderRow(join(result.path, entry.name), entry.name, 'folder');
        }
      }
      if (result.more) {
        const last = result.entries.at(-1).name;
        $('more').hidden = false;
        $('more').onclick = () => browse(path, last);
      }
    }
    empty.hidden = $('folders').childElementCount > 0 || !$('more').hidden;
    empty.textContent = 'No subfolders';
  } catch (error) {
    if (request.signal.aborted) return;
    empty.hidden = true;
    // A list failure can mean either a file or an unreadable directory.
    if (path && !after && error.code === ErrorCode.FAILED) {
      const stat = await nodi.devices.call({
        device, capability: 'system.files', version: 1, operation: 'stat',
        input: { path }, signal: request.signal, prompt: false,
      }).catch(() => null);
      if (request.signal.aborted) return;
      if (stat?.info.kind === 'file') return showError({ code: DiskUsageError.NOT_FOLDER });
    }
    if (path.startsWith('~/') && error.code === ErrorCode.NOT_FOUND) error = { code: DiskUsageError.HOME_MISSING };
    showError(error, () => browse(path, after));
  }
}

function space({ total, free }) {
  $('space').hidden = !total;
  if (!total) return;
  $('capacity').textContent = bytes(free) + ' free of ' + bytes(total);
  $('used').value = 100 * (1 - free / total);
}

async function start() {
  const path = $('path').value;
  if (!device || !path || deleting) return;
  reset();
  const run = session = new AbortController();
  $('picker').hidden = true;
  $('scanning').hidden = false;
  $('current').textContent = path;
  $('counts').textContent = '';
  controls();
  try {
    const stream = await nodi.devices.open({
      device, capability, version: 1, operation: 'scan', input: { path }, signal: run.signal,
    });
    if (run !== session) return stream.close();
    run.connection = stream;
    const decoder = new TextDecoder();
    let buffer = '';
    for (;;) {
      const chunk = await stream.read();
      if (run !== session) return;
      if (!chunk) throw { code: ErrorCode.UNAVAILABLE };
      buffer += decoder.decode(chunk, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop();
      for (const line of lines) {
        const info = JSON.parse(line);
        if (info.pathError) throw { code: info.pathError };
        if (info.scan) {
          $('tabs').value = 'usage';
          showSnapshot(info);
        } else {
          if ($('path').value === path && path.startsWith('~')) $('path').value = info.path;
          space(info.space);
          $('current').textContent = info.path;
          $('counts').textContent = total(info) + (info.skipped ? ' · ' + info.skipped + ' skipped' : '');
        }
      }
    }
  } catch (error) {
    if (run !== session) return;
    reset();
    if (!run.connection && error.code === ErrorCode.NOT_FOUND) error = { code: DiskUsageError.UNSUPPORTED };
    showError(error, [DiskUsageError.RELATIVE_PATH, DiskUsageError.NOT_FOLDER].includes(error.code) ? null : start);
  }
}

async function showSnapshot(info, restore) {
  snapshot = info;
  space(info.space);
  $('scanning').hidden = true;
  $('results').hidden = false;
  $('total').textContent = total(info.root);
  for (const kind of ['skipped', 'failed']) {
    $(kind).hidden = !info[kind];
    $(kind).textContent = number.format(info[kind]) + (kind === 'failed' ? ' not deleted' : ' skipped');
  }
  entries = new Map();
  layers = new Map();
  tree.setChildren(null, []);
  $('files').replaceChildren();
  largestFile = null;
  tree.hidden = false;
  $('tree-empty').hidden = true;
  info.root.path = info.root.name;
  info.root.key = '1';
  entries.set('1', info.root);
  controls();
  const path = [];
  for (let folder = restore; folder?.id > 1; folder = folder.parent) path.push(folder.key);
  const loaded = select(info.root);
  switchTab();
  await loaded;
  for (const key of path.reverse()) {
    const child = entries.get(key);
    if (snapshot !== info || child?.parent !== selected || !child) break;
    await select(child);
  }
}

async function page(view, offset, folder) {
  return nodi.devices.call({
    device, capability, version: 1, operation: 'page', signal: session.signal,
    input: { scan: snapshot.scan, view, offset, ...(folder ? { folder } : {}) },
  });
}

function treeItem(item) {
  const fraction = item.parent.size ? item.size / item.parent.size * 100 : 0;
  const percent = fraction > 0 && fraction < 0.1 ? '<0.1' : number.format(fraction);
  return {
    id: item.key, text: item.name, icon: item.id > 0 ? 'folder' : item.id === 0 ? 'list' : 'file',
    expandable: item.id > 0, detail: bytes(item.size) + ' · ' + percent + '%',
  };
}

function currentFolder() {
  return selected.id > 0 ? selected : selected.parent;
}

async function load(folder) {
  if (!folder || layers.has(folder.id)) return;
  const state = snapshot;
  const items = [];
  const parentKey = folder === state.root ? null : folder.key;
  layers.set(folder.id, items);
  try {
    for (;;) {
      const data = await page('folder', items.length, folder.id);
      if (state !== snapshot) return;
      for (const item of data.items) {
        item.key = item.id ? String(item.id) : 'other-' + folder.id;
        item.parent = folder;
        item.path = item.id ? join(folder.path, item.name) : '';
        entries.set(item.key, item);
        items.push(item);
      }
      if (!data.more) break;
    }
    tree.setChildren(parentKey, items.map(treeItem));
    if (!parentKey) {
      $('tree-empty').hidden = items.length > 0;
      tree.hidden = !items.length;
    }
    if (currentFolder() === folder) map(items, selected);
  } catch (error) {
    if (state !== snapshot) return;
    layers.delete(folder.id);
    if (parentKey) tree.setError(parentKey, message(error));
    else showError(error, () => load(folder));
  }
}

function select(item, fromTree = false) {
  if (!item) return;
  selected = item;
  const folder = currentFolder();
  if (!fromTree) {
    tree.value = item === snapshot.root ? '' : item.key;
    if (item.id > 1) tree.expand(item.key);
  }
  map(layers.get(folder.id) || [], item);
  actions();
  return load(folder);
}

function active() {
  return $('tabs').value === 'largest' ? largestFile : selected;
}

function actions() {
  const item = active();
  const label = item ? (item.path || item.name) + ' · ' + total(item) : 'Largest files';
  $('selection').textContent = label;
  $('selection').title = label;
  $('back').hidden = $('tabs').value === 'largest';
  $('back').disabled = !item?.parent;
  $('copy').disabled = !item?.path;
  $('delete').disabled = deleting || !item?.id || item.id === 1 || !!item.protected;
}

function back() {
  if (!$('results').hidden && $('tabs').value === 'usage' && selected?.parent) select(selected.parent);
}

async function largest() {
  const state = snapshot;
  const items = [];
  try {
    for (;;) {
      const data = await page('largest', items.length);
      if (state !== snapshot) return;
      items.push(...data.items);
      if (!data.more) break;
    }
    const rows = items.map(file => {
      const item = row(file.name, 'file', parent(file.path));
      item.title = file.path;
      const modified = detail(date.format(new Date(file.modified ?? 0)));
      modified.className = 'time';
      item.append(modified, detail(bytes(file.size)));
      function choose() {
        $('files').querySelector('[selected]')?.removeAttribute('selected');
        item.selected = true;
        largestFile = file;
        actions();
      }
      item.addEventListener('click', choose);
      item.addEventListener('contextmenu', event => {
        event.preventDefault();
        choose();
        menu(file, event.clientX, event.clientY);
      });
      return item;
    });
    $('files').replaceChildren(...rows);
    $('files-empty').hidden = !!rows.length;
  } catch (error) {
    if (state === snapshot) showError(error, largest);
  }
}

function switchTab() {
  const list = $('tabs').value === 'largest';
  $('largest').hidden = !list;
  $('usage').hidden = list;
  if (list && !$('files').childElementCount) largest();
  actions();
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

async function menu(item, x, y) {
  if (!item?.id || deleting) return;
  const state = snapshot;
  try {
    const choice = await nodi.menu.open({
      x, y, items: [
        { id: 'copy', label: 'Copy path' },
        { id: 'download', label: 'Download' },
        { id: 'delete', label: 'Delete…', danger: true, disabled: !!item.protected },
      ],
    });
    if (state !== snapshot) return;
    if (choice === 'copy') copy(item);
    if (choice === 'download') nodi.files.download({ device, paths: [item.path] }).catch(downloadError);
    if (choice === 'delete') confirmDelete(item);
  } catch (error) {
    showError(error);
  }
}

async function copy(item) {
  if (!item?.path) return;
  // Sandboxed frames often lack permission for the async clipboard API.
  const onCopy = event => {
    event.preventDefault();
    event.clipboardData.setData('text/plain', item.path);
  };
  document.addEventListener('copy', onCopy);
  try {
    if (!document.execCommand('copy')) await navigator.clipboard.writeText(item.path);
    nodi.notices.show({ kind: 'done', text: 'Path copied.' });
  } catch {
    nodi.notices.show({ kind: 'error', text: 'Could not copy the path.', detail: item.path });
  } finally {
    document.removeEventListener('copy', onCopy);
  }
}

function confirmDelete(item) {
  if (!item?.id || item.id === 1 || item.protected || deleting) return;
  pending = item;
  $('target').textContent = item.path;
  $('details').textContent = devices.find(d => d.id === device).name + ' · ' + total(item);
  $('confirm').showModal();
}

async function erase() {
  const item = pending;
  if (!item || deleting || !snapshot) return;
  const state = snapshot;
  deleting = true;
  controls();
  actions();
  const progress = nodi.notices.show({ kind: 'progress', text: 'Deleting…', detail: item.path, progress: null });
  try {
    // Start the effect in the confirmation button's click event.
    const result = nodi.devices.call({
      device, capability, version: 1, operation: 'delete', timeout: 86400000, signal: session.signal,
      input: { scan: state.scan, id: item.id, parent: item.parent.id ?? item.parent },
    });
    $('confirm').close();
    const info = await result;
    if (snapshot !== state) return;
    showSnapshot(info, typeof item.parent === 'object' ? item.parent : null);
    if (info.failed) problems('failed');
    else nodi.notices.show({ kind: 'done', text: 'Deleted.', detail: item.path });
  } catch (error) {
    if (snapshot === state) showError(error, () => confirmDelete(item), false);
  } finally {
    progress.close();
    deleting = false;
    controls();
    if (snapshot) actions();
  }
}

async function problems(view, more = false) {
  if (!more) {
    issueView = view;
    issueOffset = 0;
    $('issues').replaceChildren();
    const count = snapshot.skippedFolders;
    const rest = snapshot.skipped - count;
    $('problems').heading = view === 'failed' ? 'Couldn’t delete' :
      'Skipped ' + number.format(count) + (count === 1 ? ' folder' : ' folders') +
      (rest ? ' and ' + number.format(rest) + (rest === 1 ? ' other item' : ' other items') : '');
    $('problems').showModal();
  }
  const state = snapshot;
  $('next').hidden = true;
  try {
    const data = await page(view, issueOffset);
    if (snapshot !== state || issueView !== view) return;
    for (const entry of data.items) {
      const line = document.createElement('p');
      const reason = document.createElement('small');
      reason.textContent = entry.reason;
      line.append(entry.path, reason);
      $('issues').append(line);
    }
    issueOffset += data.items.length;
    $('next').hidden = !data.more;
  } catch (error) {
    if (snapshot !== state) return;
    $('problems').close();
    showError(error, () => problems(view));
  }
}

$('device').addEventListener('change', () => changeDevice());
$('path').addEventListener('input', controls);
$('path').addEventListener('keydown', event => {
  if (event.key === 'Enter' && !event.isComposing) start();
});
$('browse').addEventListener('click', () => browse($('path').value));
$('roots').addEventListener('click', () => browse(''));
$('up').addEventListener('click', () => browse(parent($('path').value)));
$('scan').addEventListener('click', start);
$('cancel').addEventListener('click', reset);
$('tabs').addEventListener('change', switchTab);
$('back').addEventListener('click', back);
nodi.window.onNavigate(direction => { if (direction === 'back') back(); });
tree.addEventListener('expand', ({ detail }) => {
  if (!detail.loaded) load(entries.get(detail.id));
});
tree.addEventListener('change', () => select(entries.get(tree.value), true));
tree.addEventListener('menu', ({ detail }) => menu(entries.get(detail.id), detail.x, detail.y));
tree.addEventListener('keydown', event => {
  if (event.key === 'Delete') confirmDelete(entries.get(tree.value));
});
$('copy').addEventListener('click', () => copy(active()));
$('delete').addEventListener('click', () => confirmDelete(active()));
$('keep').addEventListener('click', () => $('confirm').close());
$('confirm').addEventListener('close', () => { pending = null; });
$('erase').addEventListener('click', erase);
$('skipped').addEventListener('click', () => problems('skipped'));
$('failed').addEventListener('click', () => problems('failed'));
$('close').addEventListener('click', () => $('problems').close());
$('next').addEventListener('click', () => problems(issueView, true));
window.addEventListener('pagehide', () => session?.connection?.close());

async function init() {
  try {
    updateDevices(await nodi.devices.list());
    nodi.devices.subscribe(updateDevices);
  } catch (error) {
    showError(error, init);
  }
}

await nodi.ready();
init();
