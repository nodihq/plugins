import { ErrorCode } from '/sdk/nodi.js';
import { audio, basename, dirname, fallback, fileKey, isSong, validLocation } from '../shared.js';
import { $, button, el, icon, menu, nodi, problem, row, system } from './common.js';
import { albumKey, byAlbum, byName, countText, folderKey, library } from './library.js';
import { createPlayer } from './player.js';
import { discard, tile } from './art.js';

const navigation = $('navigation'), tabs = $('tabs'), search = $('search');
const rowHeight = 52;
const labels = { artists: 'Artists', albums: 'Albums', folders: 'Folders', songs: 'Songs', playlists: 'Playlists',
  queue: 'Play queue', manage: 'Library folders' };
let tab = 'songs', query = '', frame;
const lists = {};
for (const page of navigation.querySelectorAll('ui-page')) lists[page.name] = createList(page);
nodi.notices.attach(navigation, () => nodi.window.focus(lists[navigation.current.name].viewport));
const data = library(() => schedule(true));
const player = createPlayer(schedule, resolve);

function schedule(libraryChanged = false) {
  // Playback and selection changes don't invalidate the group that opened a page.
  for (const list of Object.values(lists)) {
    if (libraryChanged || list.makeRow === songRow || list.locked !== player.locked) list.dirty = true;
  }
  if (!frame) frame = requestAnimationFrame(render);
}

function go(next) {
  tab = next;
  query = '';
  navigation.push('library');
}

function overlay(next) {
  const { name, params } = navigation.current;
  if (name !== 'overlay') return navigation.push('overlay', next);
  if (params === next) return navigation.pop();
  // Replace the overlay in one paint, keeping the page underneath it.
  navigation.classList.add('instant');
  navigation.pop();
  navigation.push('overlay', next);
  navigation.classList.remove('instant');
}

function showQueue() {
  navigation.classList.add('instant');
  if (navigation.current.name !== 'library') navigation.push('library');
  navigation.push('overlay', 'queue');
  navigation.classList.remove('instant');
}

function createList(page) {
  page.append($('list-header').content.cloneNode(true));
  // The library scrollbar starts below its header. Detail pages scroll as a whole.
  const viewport = page.querySelector('main') || page;
  const rows = el('ui-list', null, { class: 'rows' });
  const empty = el('ui-empty');
  viewport.append(rows, empty);
  const list = {
    page, viewport, rows, empty, fill, items: [], selected: new Set(), anchor: 0,
    heading: page.querySelector('h2'), count: page.querySelector('small'), actions: page.querySelector('.actions'),
  };

  // Only mount rows around the viewport. Reuse overlapping rows during scrolling
  // so their artwork, keyboard focus and menu buttons stay in place.
  function fill() {
    if (page.inert) return;
    const { items, makeRow } = list;
    const first = Math.max(0, Math.floor((viewport.scrollTop - rows.offsetTop) / rowHeight) - 4);
    const last = Math.min(items.length, first + Math.ceil(viewport.clientHeight / rowHeight) + 9);
    const keep = new Map();
    for (const node of [...rows.children]) {
      const index = Number(node.dataset.index);
      if (index >= first && index < last) keep.set(index, node);
      else {
        discard(node);
        node.remove();
      }
    }
    let next = null;
    for (let index = last - 1; index >= first; index--) {
      let node = keep.get(index);
      if (!node) {
        node = makeRow(items[index], index, list);
        node.dataset.index = index;
        node.style.top = index * rowHeight + 'px';
        node.setAttribute('aria-posinset', index + 1);
        node.setAttribute('aria-setsize', items.length);
        rows.insertBefore(node, next);
      }
      next = node;
    }
  }
  viewport.addEventListener('scroll', fill);
  new ResizeObserver(fill).observe(viewport);

  return list;
}

function groupKey(song) {
  return tab === 'artists' ? song.artist : tab === 'albums' ? albumKey(song) : folderKey(song);
}

function groups(query) {
  const map = new Map();
  for (const song of data.songs) {
    if (query && !song.search.includes(query)) continue;
    const key = groupKey(song);
    let group = map.get(key);
    if (!group) {
      const path = dirname(song.path);
      const name = tab === 'artists' ? song.artist : tab === 'albums' ? song.album : basename(path) || path;
      const sub = tab === 'folders' ? data.label(song.device) + ' · ' + path :
        tab === 'albums' ? song.albumArtist || song.artist : '';
      group = { key, name, sub, tracks: [] };
      map.set(key, group);
    }
    group.tracks.push(song);
  }
  return map;
}

function groupRow(group) {
  const { key, name, sub, tracks } = group;
  const songs = tab === 'playlists' ? tracks.map(resolve) : tracks;
  const art = songs.find(s => s.artSource || s.art) || songs.find(s => s.cover);
  const symbol = tab === 'artists' ? 'user' : tab === 'folders' ? 'folder' : tab === 'playlists' ? 'list' : null;
  const node = row(name, [sub, countText(tracks.length)].filter(Boolean).join(' · '),
    tile(art?.artSource || art, symbol), () => navigation.push('tracks', key));
  if (tab === 'playlists') {
    menu(node, [
      ['Rename…', () => data.edit(group)],
      ['Delete playlist', () => data.deleteList(group), true],
    ]);
  } else {
    const play = button('Play', () => player.start(songs.slice().sort(byAlbum)), 'play');
    play.disabled = player.locked;
    play.slot = 'end';
    node.append(play);
  }
  return node;
}

function manageRow(folder) {
  const node = row(folder.path, data.label(folder.device), tile(null, 'folder'));
  const remove = button('Remove from library', () => data.removeFolder(folder), 'minus');
  remove.slot = 'end';
  remove.disabled = data.scanning;
  node.append(remove);
  return node;
}

function resolve(item) {
  if (item.local) return item;
  return data.songMap.get(fileKey(item)) || { ...fallback(item), lookup: true };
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

function downloadSongs(index, { items, selected }) {
  const groups = new Map();
  for (const i of selected.has(index) ? selected : [index]) {
    const song = items[i];
    if (!song?.path) continue;
    if (!groups.has(song.device)) groups.set(song.device, new Set());
    groups.get(song.device).add(song.path);
  }
  if ([...groups.values()].some(paths => paths.size > 200)) {
    return nodi.notices.show({ kind: 'error', text: 'Select up to 200 songs per device.' });
  }
  for (const [device, paths] of groups) {
    nodi.files.download({ device, paths: [...paths] }).catch(downloadError);
  }
}

function songRow(song, index, list) {
  const { items, selected, playlist } = list;
  const inQueue = list.view === 'queue';
  if (inQueue) player.lookup(song);
  const node = row(song.title, song.local ? '' : song.artist + ' · ' + song.album, tile(song.artSource || song), event => {
    if (!song.local && (event.ctrlKey || event.metaKey || event.shiftKey)) {
      if (event.shiftKey) {
        if (!event.ctrlKey && !event.metaKey) selected.clear();
        for (let i = Math.min(list.anchor, index); i <= Math.max(list.anchor, index); i++) {
          if (items[i]?.path) selected.add(i);
        }
      } else {
        list.anchor = index;
        if (selected.has(index)) selected.delete(index);
        else selected.add(index);
      }
      schedule();
      return;
    }
    selected.clear();
    list.anchor = index;
    if (inQueue) player.select(song);
    else player.start(items, index);
  });
  if (!song.local) node.title = song.title + '\n' + data.label(song.device) + ' · ' + song.path;
  node.selected = selected.size ? selected.has(index) : inQueue ? song === player.current :
    !!player.current && fileKey(song) === fileKey(player.current);
  const actions = song.local ? [] : [
    ['Download', () => downloadSongs(index, list)],
    ['Add to playlist…', () => data.edit(null, song)],
  ];
  node.disabled = player.locked;
  if (!player.locked) {
    if (inQueue) actions.push(['Remove from queue', () => player.remove(song)]);
    else actions.unshift(['Add to queue', () => player.enqueue([song])]);
  }
  if (playlist) {
    const grip = el('span', null, { slot: 'end', class: 'grip', title: 'Drag to reorder' });
    grip.append(icon('grip-vertical'));
    node.append(grip);
    actions.push(['Remove from playlist', () =>
      data.savePlaylist({ ...playlist, tracks: playlist.tracks.filter((_, i) => i !== index) })]);
  }
  if (actions.length) menu(node, actions);
  return node;
}

function render() {
  cancelAnimationFrame(frame);
  frame = 0;
  const { name, params } = navigation.current;
  const list = lists[name];
  const view = name === 'overlay' ? (params === 'manage' ? 'manage' : 'queue') : tab;
  const detail = name === 'tracks' ? params : '';
  if (name === 'tracks' && (!detail || tab === 'songs')) return navigation.pop();
  tabs.value = view;
  $('queue').setAttribute('aria-pressed', String(view === 'queue'));
  $('scan').disabled = data.scanning || !data.folders.length;
  $('library').querySelector('[value=add]').toggleAttribute('disabled', data.scanning);
  search.disabled = name === 'overlay' || (view === 'playlists' && !!detail);
  search.value = name === 'overlay' ? '' : query;

  // Keep mounted controls (including the restored focus) on an unchanged page.
  if (!list.dirty && list.view === view && list.detail === detail && list.query === query) {
    list.fill();
    return;
  }
  const { actions, rows, selected, empty, items: previousItems } = list;
  actions.replaceChildren();
  let items, playlist;
  let heading = labels[view];
  let noMatches = 'No matches';
  let emptyAction;
  const filter = query.trim().toLowerCase();
  const matches = text => text.toLowerCase().includes(filter);
  let makeRow = songRow;
  if (view === 'queue') {
    items = player.queue.slice();
    noMatches = 'The queue is empty';
  } else if (view === 'manage') {
    items = data.folders;
    makeRow = manageRow;
    const add = button('Add folder…', data.addFolder);
    add.disabled = data.scanning;
    actions.append(add);
    noMatches = 'No folders added';
  } else if (view === 'playlists') {
    playlist = data.playlists.get(detail);
    if (detail && !playlist) return navigation.pop();
    if (playlist) {
      heading = playlist.name;
      items = playlist.tracks.map(resolve);
      actions.append(button('Rename', () => data.edit(playlist), 'pencil'));
      noMatches = 'This playlist is empty';
      emptyAction = button('Browse songs', () => go('songs'));
    } else {
      items = [...data.playlists.values()].filter(p => matches(p.name)).sort(byName);
      makeRow = groupRow;
      actions.append(button('New playlist…', () => data.edit()));
      if (!filter) noMatches = 'No playlists yet';
    }
  } else {
    if (view === 'songs') items = filter ? data.songs.filter(s => s.search.includes(filter)) : data.songs;
    else {
      const map = groups(filter);
      if (detail) {
        const group = map.get(detail);
        if (!group && !data.songs.some(song => groupKey(song) === detail)) return navigation.pop();
        heading = group?.name || labels[view];
        items = group?.tracks.sort(byAlbum) || [];
      } else {
        items = [...map.values()].sort(byName);
        makeRow = groupRow;
      }
    }
    if (!filter && !data.songs.length) {
      if (data.loading || data.scanning) noMatches = data.loading ? 'Loading music…' : 'Scanning music…';
      else if (data.folders.length) {
        noMatches = 'No songs found';
        emptyAction = button('Scan library', () => data.scan());
      } else {
        noMatches = 'Choose a folder to start your library.';
        emptyAction = button('Add folder…', data.addFolder);
        emptyAction.variant = 'primary';
      }
    }
  }
  if (list.view !== view || list.detail !== detail || makeRow !== songRow || previousItems.length !== items.length ||
      ((selected.size || list.anchor) && previousItems.some((song, i) =>
        song !== items[i] && fileKey(song) !== fileKey(items[i])))) {
    selected.clear();
    list.anchor = 0;
  }
  if (makeRow === songRow && items.length && view !== 'queue') {
    const play = button('Play all', () => player.start(items));
    play.disabled = player.locked;
    actions.append(play);
  }
  Object.assign(list, { view, detail, query, items, playlist, makeRow, locked: player.locked, dirty: false });
  list.heading.textContent = list.heading.title = heading;
  list.count.textContent = items.length ? String(items.length) : '';
  empty.hidden = !!items.length;
  if (!items.length) {
    empty.replaceChildren(noMatches);
    if (emptyAction) {
      emptyAction.slot = 'actions';
      empty.append(emptyAction);
    }
  }
  discard(rows);
  rows.replaceChildren();
  rows.style.height = items.length * rowHeight + 'px';
  list.fill();
}

const dragType = 'nodihq.music/track';
const fileType = 'files/entries';
function overFiles() {
  if (player.locked || $('picker').open || $('editor').open) return null;
  return { copy: 'Add to queue' };
}
async function dropFiles(value) {
  if (player.locked) return;
  const { device, paths } = value || {};
  if (!Array.isArray(paths) || !paths.length || !paths.every(path =>
    validLocation({ device, path }) && /[^/\\]/.test(path.slice(path.startsWith('/') ? 1 : 3)))) {
    return nodi.notices.show({ kind: 'error', text: 'This selection contains an invalid path.' });
  }
  const files = paths.map(path => ({ device, path })).filter(isSong);
  const songs = [];
  let missing;
  try {
    const source = (await nodi.devices.list()).find(d => d.id === device);
    if (!source?.online) throw { code: ErrorCode.UNAVAILABLE };
    for (let i = 0; i < files.length; i += 4) {
      const batch = files.slice(i, i + 4);
      const results = await Promise.all(batch.map(async file => {
        try {
          return await system(device, 'stat', { path: file.path });
        } catch (error) {
          if (error.code !== ErrorCode.NOT_FOUND) throw error;
          missing = error;
        }
      }));
      for (const [index, result] of results.entries()) {
        if (result?.info.kind === 'file') songs.push(resolve(batch[index]));
      }
    }
  } catch (error) {
    return problem(error, () => dropFiles(value));
  }
  if (missing) problem(missing, songs.length ? null : () => dropFiles(value));
  if (!songs.length) {
    if (!missing) nodi.notices.show({ kind: 'error', text: 'No playable songs in this selection.' });
    return;
  }
  return player.enqueue(songs);
}
async function droppedSongs(id) {
  const songs = [];
  let skipped = false;
  try {
    for await (const { file } of nodi.files.dropped(id)) {
      if (!file || !audio.test(file.name)) skipped = true;
      else songs.push({ title: file.name, local: file });
    }
  } catch (error) {
    if (error.code === ErrorCode.NOT_FOUND) {
      $('redrop').hidden = false;
      return songs;
    }
    skipped = true;
  }
  if (songs.length) $('redrop').hidden = true;
  if (!songs.length || skipped) nodi.notices.show({ kind: 'error', text: 'Couldn’t open some songs.' });
  return songs;
}

async function dropSongs({ type, value }) {
  if (type === fileType) return dropFiles(value);
  const songs = await droppedSongs(value.files);
  if (songs.length) player.enqueue(songs);
}

nodi.drag.target(document.body, {
  accepts: [fileType, 'browser-files'], onOver: overFiles, onDrop: dropSongs,
});
const trackList = lists.tracks;
let drag;
function clearDrop() {
  trackList.rows.querySelector('[data-drop]')?.removeAttribute('data-drop');
}
function insertion(y) {
  const { items, rows } = trackList;
  return Math.max(0, Math.min(items.length, Math.round((y - rows.getBoundingClientRect().top) / rowHeight)));
}
nodi.drag.source(trackList.rows, {
  onStart(event) {
    const { playlist } = trackList;
    const grip = event.target.closest('.grip');
    if (trackList.page.inert || !playlist || !grip) return null;
    const index = Number(grip.closest('ui-list-item').dataset.index);
    drag = { playlist, index };
    return { type: dragType, value: index, count: 1, label: '1 song' };
  },
  onEnd() { clearDrop(); drag = null; },
});
nodi.drag.target(trackList.page, {
  accepts: [dragType, fileType, 'browser-files'], scroll: true,
  onOver({ type, y }) {
    clearDrop();
    if (type !== dragType) return overFiles();
    const { rows, items, playlist } = trackList;
    if (trackList.page.inert || !drag || drag.playlist !== playlist) return null;
    const index = insertion(y);
    const target = rows.querySelector('[data-index="' + Math.min(index, items.length - 1) + '"]');
    if (target) target.dataset.drop = index === items.length ? 'after' : 'before';
    return { copy: 'Reorder playlist' };
  },
  onLeave: clearDrop,
  onDrop({ type, from, value, y }) {
    clearDrop();
    if (type !== dragType) return dropSongs({ type, value });
    const { playlist } = trackList;
    if (trackList.page.inert || !drag || drag.playlist !== playlist || value !== drag.index ||
        from?.app !== nodi.app.id || from.window !== nodi.window.id) return;
    const tracks = playlist.tracks.slice();
    const at = insertion(y);
    const [song] = tracks.splice(value, 1);
    tracks.splice(at > value ? at - 1 : at, 0, song);
    data.savePlaylist({ ...playlist, tracks });
  },
});

tabs.addEventListener('change', () => go(tabs.value));
navigation.addEventListener('change', () => {
  if (navigation.current.name === 'library') data.openIndex();
  render();
});
lists.library.page.addEventListener('enter', () => {
  lists.library.viewport.scrollTop = 0;
  render();
});
$('queue').onclick = () => overlay('queue');
$('library').addEventListener('click', event => {
  const item = event.target.closest('ui-menu-item');
  if (item?.value === 'add') data.addFolder();
  if (item?.value === 'manage') overlay('manage');
  if (item?.value === 'create') data.edit();
});
$('scan').onclick = () => data.scan();
for (const cancel of document.querySelectorAll('[data-cancel]')) cancel.onclick = () => cancel.closest('ui-dialog').close();
search.addEventListener('input', () => {
  query = search.value;
  lists[navigation.current.name].viewport.scrollTop = 0;
  schedule();
});
navigation.window = nodi.window;

const opened = nodi.window.params?.open;
const direct = Array.isArray(opened) && opened.length && opened.every(isSong);
const dropped = opened?.[0]?.dropped;
if (direct || dropped) showQueue();
else render();
await nodi.ready();
const songs = dropped ? await droppedSongs(dropped) : [];
player.init(direct ? opened : songs.length ? songs : null);
data.load(!direct && !dropped);
