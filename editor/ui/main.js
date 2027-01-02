import { $, nodi, files, parent, normalize, validPath, report } from './files.js';
import { openDrop, restore } from './tabs.js';
import { bindMenu, edit, lastFolder, refresh, showFolder } from './tree.js';
import { bindSearch, reset, sidebar } from './search.js';

const select = $('#devices');
const places = $('#places');
let devices = [];
let folder;
let roots;
let generation = 0;

function deviceName(id) {
  return devices.find(device => device.id === id)?.name ?? id;
}

function validLocation(file) {
  return devices.some(device => device.id === file?.device) && validPath(file.path);
}

function setDevices(list) {
  devices = list;
  const selected = select.value;
  select.replaceChildren(...list.map(device =>
    new Option(device.name + (device.self ? ' (This device)' : device.online ? '' : ' (Offline)'), device.id)));
  if (list.some(device => device.id === selected)) select.value = selected;
  else if (folder && list.length) navigate(select.value);
}

function setPlaces(value) {
  roots = value;
  for (const item of places.querySelectorAll('[data-drive]')) item.remove();
  for (const path of value?.roots ?? []) {
    if (!validPath(path)) continue;
    const item = document.createElement('ui-menu-item');
    item.dataset.drive = '';
    item.value = item.textContent = path;
    places.append(item);
  }
  places.disabled = !value;
}

async function navigate(device, requested, selected) {
  if (!devices.some(item => item.id === device)) return;
  if (requested != null && !validPath(requested)) {
    nodi.notices.show({ kind: 'error', text: 'Enter an absolute folder path.' });
    return;
  }
  const turn = ++generation;
  const retry = () => navigate(device, requested, selected);
  select.value = device;
  const switching = device !== folder?.device || !roots;
  if (switching) setPlaces(null);
  const saved = await lastFolder(device);
  if (turn !== generation) return;
  let path = requested ?? saved?.path;
  if (switching) {
    const loading = files(device, 'roots').then(value => {
      if (turn === generation) setPlaces(value);
      return value;
    }).catch(error => {
      if (turn === generation && !path) report('Couldn’t open this device.', error, retry);
    });
    if (!path) {
      const value = await loading;
      if (turn !== generation) return;
      path = value?.home;
      if (!validPath(path)) path = value?.roots.find(validPath);
      if (value && !path) nodi.notices.show({ kind: 'error', text: 'No supported folder is available.' });
    }
  }
  if (!path) {
    if (folder) select.value = folder.device;
    $('#tree-message').textContent = 'No folder open';
    return;
  }
  path = normalize(path);
  reset();
  sidebar(false);
  folder = { device, path };
  await showFolder(device, path, saved?.path === path ? saved.expanded : [], selected);
}

async function start() {
  const session = await nodi.window.getSession().catch(() => null);
  const incoming = nodi.window.params?.open;
  const dropped = incoming?.[0]?.dropped;
  const validSession = Array.isArray(session?.tabs);
  try {
    setDevices(await nodi.devices.list());
  } catch (error) {
    if (!dropped && !(validSession && session.tabs.some(file => file.dropped))) {
      report('Couldn’t load devices.', error, start);
      return;
    }
  }
  if (!devices.length) {
    $('#tree-message').textContent = 'No devices available';
  }
  const fromFiles = Array.isArray(incoming) && incoming.length && incoming.every(validLocation);
  const tabs = validSession ? session.tabs.filter(file => validLocation(file) || typeof file?.dropped === 'string') :
    fromFiles ? incoming.map(({ device, path }) => ({ device, path: normalize(path) })) : [];
  const first = tabs.find(file => file.path);
  const root = validLocation(session?.root) ? session.root : first ? { device: first.device, path: parent(first.path) } :
    { device: (devices.find(device => device.self) ?? devices[0])?.id };
  const opening = navigate(root.device, root.path, first?.path);
  await restore(tabs, validSession ? session.active : 0, deviceName);
  if (dropped && !validSession) await openDrop(dropped);
  await opening;
}

nodi.drag.target(document.body, {
  accepts: ['browser-files'],
  onOver: () => ({ copy: 'Open text files' }),
  onDrop: ({ value }) => openDrop(value.files),
});

select.addEventListener('change', () => navigate(select.value));
places.addEventListener('click', event => {
  const item = event.target.closest('ui-menu-item');
  if (item && folder && roots) navigate(folder.device, item.value === 'home' ? roots.home : item.value);
});
$('#location').addEventListener('submit', event => {
  event.preventDefault();
  navigate(select.value, $('#path').value);
});
$('#up').addEventListener('click', () => {
  if (folder) navigate(folder.device, parent(folder.path));
});
$('#refresh').addEventListener('click', () => folder ? refresh() : start());
$('#sidebar').addEventListener('click', () => $('ui-split').classList.toggle('collapsed'));
function create() {
  sidebar(false);
  edit('file');
}
$('ui-tabs').addEventListener('add', create);
$('#create').addEventListener('click', create);
bindMenu(navigate);
bindSearch(() => folder);

// Selection changes reach plugin frames as focus transitions. The SDK's
// window subscription only fires when visibility changes.
let left = false;
window.addEventListener('blur', () => { left = true; });
window.addEventListener('focus', () => {
  if (!left) return;
  left = false;
  requestAnimationFrame(() => {
    if (nodi.window.selected && nodi.window.visible && document.hasFocus()) refresh();
  });
});
nodi.devices.subscribe(setDevices);
await nodi.ready();
start();
