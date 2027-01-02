import { connect, ErrorCode } from '/sdk/nodi.js';
import { failure, files, openFile, parent, readFolder, size, time, validPath, video } from './files.js';
import { finished, watchHistory } from './history.js';
import { createPlayer } from './player.js';

const nodi = await connect();
const byId = id => document.getElementById(id);
const nav = byId('content');
const deviceSelect = byId('devices');
const entries = byId('entries');
const retry = byId('retry');
let devices = [];
let device;
let path;
let contents;
let navigation;
let folderNotice;
let playing;
const progress = new Map();

nodi.notices.attach(nav, () => nodi.window.focus(playing ? byId('play') : deviceSelect));
const history = watchHistory(nodi, updateProgress);
const player = createPlayer(nodi, history, {
  onOpen(file) {
    playing = file;
    nodi.window.setSession(file.local ? { dropped: file.name } : null).catch(() => {});
    nav.push('player');
    nodi.window.focus(byId('player'));
    setTitle(file.name);
  },
  onFolder(file) {
    browse(file.device, parent(file.path), false);
  },
});

function setTitle(title) {
  const name = playing?.local ? undefined : devices.find(d => d.id === device)?.name;
  nodi.window.setTitle(title.slice(0, 200).toWellFormed(), { device: name }).catch(() => {});
}

function updateProgress() {
  if (playing) return;
  for (const [file, label] of progress) {
    const record = history.get(file);
    label.hidden = !record;
    if (record) {
      label.textContent = finished(record) ? 'Watched' : `${time(record.position)} / ${time(record.duration)}`;
    }
  }
}

function row(file, icon, run) {
  const item = document.createElement('ui-list-item');
  item.interactive = true;
  item.title = file.name;
  const symbol = document.createElement('ui-icon');
  symbol.name = icon;
  symbol.slot = 'icon';
  item.append(symbol, file.name);
  item.addEventListener('click', run);
  return item;
}

function message(text, run) {
  byId('empty').hidden = false;
  byId('message').textContent = text;
  retry.hidden = !run;
  retry.onclick = run ?? null;
}

function showFolder(reveal) {
  const { folders, videos } = contents;
  const fragment = document.createDocumentFragment();
  for (const folder of folders) {
    fragment.append(row(folder, 'folder', () => browse(device, folder.path)));
  }
  for (const file of videos) {
    const item = row(file, 'play', () => player.open(file, contents));
    const label = document.createElement('span');
    label.slot = 'subtitle';
    progress.set(file, label);
    const bytes = document.createElement('span');
    bytes.slot = 'end';
    bytes.textContent = size(file.size);
    item.append(label, bytes);
    fragment.append(item);
  }
  entries.replaceChildren(fragment);
  updateProgress();
  byId('empty').hidden = true;
  if (!folders.length && !videos.length) message('No videos in this folder.');
  const counts = [`${videos.length} video${videos.length === 1 ? '' : 's'}`];
  if (folders.length) counts.push(`${folders.length} folder${folders.length === 1 ? '' : 's'}`);
  byId('summary').textContent = counts.join(' · ');
  // Subtitle slots affect row heights after the list is mounted.
  if (reveal) requestAnimationFrame(() => {
    if (!playing && contents?.videos === videos) revealVideo(reveal);
  });
}

function showLocation() {
  deviceSelect.value = device;
  const label = path ?? 'Home';
  byId('path').textContent = byId('path').title = label || 'Drives';
  byId('up').disabled = !path || path === '/';
  if (!playing) setTitle('Videos');
}

// A null path opens Home. The empty string represents the Windows drive list.
async function browse(id, target = null, prompt = true, reveal) {
  navigation?.abort();
  navigation = new AbortController();
  const { signal } = navigation;
  folderNotice?.close();
  device = id;
  path = target;
  contents = null;
  progress.clear();
  entries.replaceChildren();
  byId('summary').textContent = '';
  showLocation();
  message('Loading…');
  try {
    if (!path) {
      const roots = await files(nodi, device, 'roots', {}, signal, prompt);
      if (signal.aborted) return;
      if (path === null && validPath(roots.home)) {
        path = roots.home;
      } else {
        path = '';
        const folders = roots.roots.filter(validPath).map(root => ({ device, name: root, path: root }));
        contents = { folders, videos: [], subtitles: [] };
      }
      showLocation();
    }
    const result = contents ?? await readFolder(nodi, device, path, signal, prompt);
    if (signal.aborted) return;
    contents = result;
    if (playing) player.setFolder(contents);
    else showFolder(reveal);
  } catch (error) {
    if (signal.aborted) return;
    const login = [ErrorCode.DENIED, ErrorCode.CANCELED].includes(error.code);
    const text = login ? 'Admin login required.' : failure(error, 'Couldn’t open this folder.', 'Folder');
    const again = () => browse(id, target);
    message(text, again);
    retry.textContent = login ? 'Admin login' : 'Try again';
    if (playing) {
      folderNotice = nodi.notices.show({
        kind: 'error', text: `Couldn’t list nearby videos and subtitles. ${text}`,
        actions: [{ label: 'Try again', run: again }],
      });
    }
  }
}

function revealVideo(file) {
  const entry = contents.videos.find(video => video.path === file.path);
  progress.get(entry)?.parentElement.scrollIntoView({ block: 'nearest' });
}

function leavePlayer() {
  if (!playing) return;
  if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
  const file = playing;
  playing = null;
  player.release();
  folderNotice?.close();
  showLocation();
  if (file.local) {
    nodi.window.setSession({ dropped: null }).catch(() => {});
    if (device) browse(device);
    else message('No devices available.', start);
  } else if (!contents) {
    browse(file.device, parent(file.path), false, file);
  } else if (!entries.childElementCount) {
    showFolder(file);
  } else {
    updateProgress();
    revealVideo(file);
  }
}

function listDevices(list) {
  devices = list;
  deviceSelect.replaceChildren(...list.map(d => new Option(d.name + (d.self ? ' (This device)' : d.online ? '' : ' (Offline)'), d.id)));
  deviceSelect.value = device ?? '';
  deviceSelect.disabled = !list.length;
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

byId('download').onclick = () => {
  nodi.files.download({ device: playing.device, paths: [playing.path] }).catch(downloadError);
};

async function openDrop(id) {
  const choices = [];
  let skipped = false;
  try {
    for await (const { file } of nodi.files.dropped(id)) {
      if (!file || !video.test(file.name)) skipped = true;
      else choices.push({ name: file.name, local: file });
    }
  } catch (error) {
    if (error.code === ErrorCode.NOT_FOUND) return message('Drop the file here again');
    skipped = true;
  }
  if (choices.length) {
    navigation?.abort();
    folderNotice?.close();
    const remaining = choices.values();
    player.open(remaining.next().value, null, remaining);
  } else if (!playing && !contents) message('Couldn’t open this video.');
  if (skipped || choices.length !== 1) nodi.notices.show({ kind: 'error',
    text: choices.length ? 'Playing the first supported video.' : 'Couldn’t open this video.' });
}

nodi.drag.target(byId('content'), {
  accepts: ['browser-files'],
  onOver: () => ({ copy: 'Open video' }),
  onDrop: ({ value }) => openDrop(value.files),
});

async function start() {
  message('Loading…');
  const saved = await nodi.window.getSession().catch(() => null);
  const id = !saved && nodi.window.params?.open?.[0]?.dropped;
  if (saved?.dropped) {
    setTitle(saved.dropped);
    message('Drop the file here again');
  } else if (id) openDrop(id);
  try {
    listDevices(await nodi.devices.list());
  } catch (error) {
    if (!id && !saved?.dropped) message(failure(error, 'Couldn’t load devices.'), start);
    return;
  }
  if (!devices.length) {
    if (!id && !saved?.dropped) message('No devices available.', start);
    return;
  }
  const file = openFile(nodi.window.params, devices);
  device = file?.device ?? (devices.find(d => d.self) ?? devices[0]).id;
  deviceSelect.value = device;
  byId('home').disabled = false;
  byId('refresh').disabled = false;
  nodi.devices.subscribe(listDevices);
  if (playing || id || saved?.dropped) return;
  if (file) {
    path = parent(file.path);
    player.open(file);
  } else browse(device, null, false);
}

deviceSelect.addEventListener('change', () => browse(deviceSelect.value));
byId('home').addEventListener('click', () => browse(device));
byId('up').addEventListener('click', () => browse(device, parent(path) ?? ''));
byId('refresh').addEventListener('click', () => browse(device, path));
nav.addEventListener('change', event => {
  if (event.target === nav && event.detail.name === 'browser') leavePlayer();
});
// Check the folder before the navigation handles the same mouse button.
nodi.window.onNavigate(direction => {
  if (direction === 'back' && !playing && path && path !== '/') browse(device, parent(path) ?? '');
});
nav.window = nodi.window;

function dispose() {
  navigation?.abort();
  player.release();
}
nodi.window.onClose(() => {
  dispose();
  return true;
});
window.addEventListener('pagehide', dispose);
await nodi.ready();
await history.load();
start();
