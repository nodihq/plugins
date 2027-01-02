import { ErrorCode } from '/sdk/nodi.js';
import { basename, dirname, fileKey, isFolder, isSong, join, ref, validLocation } from '../shared.js';
import { $, button, el, icon, message, nodi, problem, row, stream, system } from './common.js';

const playlistKey = /^playlist\.[a-f0-9]{32}$/;
const randomId = () => Array.from(crypto.getRandomValues(new Uint8Array(16)), n => n.toString(16).padStart(2, '0')).join('');
const compare = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' }).compare;
const artPriority = ['cover.jpg', 'folder.jpg', 'front.jpg'];
export const albumKey = song => (song.albumArtist || song.artist) + '\0' + song.album;
export const folderKey = song => song.device + '\0' + dirname(song.path);
export const byAlbum = (x, y) => compare(x.album, y.album) || (x.track || 0) - (y.track || 0) || compare(x.title, y.title);
export const byName = (x, y) => compare(x.name, y.name);
export const countText = n => n + (n === 1 ? ' song' : ' songs');

export function library(changed) {
  let devices = [], folders = [], songs = [], songMap = new Map(), scanning = false, loading = true;
  const playlists = new Map();
  const cache = new Map();
  let revision = 0, indexOpen = false;
  const label = id => devices.find(device => device.id === id)?.name || 'Unavailable device';

  function rebuild() {
    const pictures = new Map();
    songMap = new Map();
    for (const folder of folders) {
      for (const item of cache.get(folder.id) || []) {
        if (item.image) {
          const key = folderKey(item), previous = pictures.get(key);
          const rank = path => artPriority.indexOf(basename(path).toLowerCase());
          if (!previous || rank(item.path) < rank(previous)) pictures.set(key, item.path);
        } else songMap.set(fileKey(item), item);
      }
    }
    songs = [...songMap.values()];
    const albums = new Map();
    for (const song of songs) {
      delete song.artSource;
      song.cover = pictures.get(folderKey(song));
      if (song.art && song.album !== 'Unknown album') {
        const key = albumKey(song);
        if (!albums.has(key)) albums.set(key, { ...song });
      }
    }
    for (const song of songs) {
      song.artSource = albums.get(albumKey(song));
      song.search = [song.title, song.artist, song.album, song.albumArtist, song.path].join('\n').toLowerCase();
    }
    songs.sort((a, b) => compare(a.title, b.title) || compare(a.artist, b.artist));
    changed();
  }

  const dirty = new Set();
  async function readIndex(refresh = []) {
    const token = ++revision;
    for (const id of refresh) dirty.add(id);
    for (const folder of folders) {
      if (cache.has(folder.id) && !dirty.has(folder.id)) continue;
      const items = [];
      let generation;
      for (let page = 0; ; page++) {
        const result = await nodi.call('page', { folder, page, ...(generation && { generation }) });
        if (token !== revision) return;
        if (result.changed) return readIndex([folder.id]);
        generation = result.generation;
        items.push(...result.rows);
        if (page + 1 >= result.pages) break;
      }
      cache.set(folder.id, items);
      dirty.delete(folder.id);
    }
    loading = false;
    rebuild();
  }

  function reload(ids) {
    return readIndex(ids).catch(error => {
      loading = false;
      changed();
      problem(error, () => reload(ids));
    });
  }

  function apply(key, value) {
    if (key === 'folders') {
      const seen = new Set();
      const next = [];
      for (const item of Array.isArray(value) ? value : []) {
        if (!isFolder(item) || seen.has(item.id)) continue;
        seen.add(item.id);
        next.push({ ...ref(item), id: item.id });
      }
      for (const old of folders) {
        if (!next.some(f => f.id === old.id && fileKey(f) === fileKey(old))) {
          cache.delete(old.id);
          dirty.delete(old.id);
        }
      }
      folders = next;
      if (indexOpen) reload();
      else changed();
    } else if (playlistKey.test(key)) {
      if (typeof value?.name === 'string' && value.name.trim() && Array.isArray(value.tracks) && value.tracks.every(isSong)) {
        playlists.set(key, { key, name: value.name.trim(), tracks: value.tracks.map(ref) });
      } else playlists.delete(key);
      changed();
    }
  }

  function save(key, value) {
    const write = value == null ? nodi.data.remove(key) : nodi.data.set(key, value);
    apply(key, value);
    write.catch(async error => {
      try { apply(key, await nodi.data.get(key)); } catch { /* The panel may still be offline. */ }
      problem(error, () => save(key, value));
    });
    return write;
  }

  function savePlaylist(list) {
    return save(list.key, { name: list.name, tracks: list.tracks.map(ref) });
  }

  function openIndex() {
    if (indexOpen) return;
    indexOpen = true;
    reload();
  }

  async function load(withIndex = true) {
    indexOpen ||= withIndex;
    try {
      devices = await nodi.devices.list();
      const keys = (await nodi.data.list()).filter(key => playlistKey.test(key));
      for (let i = 0; i < keys.length; i += 12) {
        await Promise.all(keys.slice(i, i + 12).map(async key => apply(key, await nodi.data.get(key))));
      }
      apply('folders', await nodi.data.get('folders'));
    } catch (error) {
      loading = false;
      changed();
      problem(error, load);
    }
  }
  nodi.devices.subscribe(list => { devices = list; changed(); });
  nodi.data.subscribe(({ key, value }) => apply(key, value));
  nodi.page.subscribe(({ key, value }) => {
    if (indexOpen && key === 'index' && typeof value?.id === 'string') reload([value.id]);
  });

  async function scan(selection = folders) {
    if (scanning || !selection.length) return;
    openIndex();
    scanning = true;
    changed();
    const abort = new AbortController();
    let connection, canceled = false;
    const notice = nodi.notices.show({
      kind: 'progress', text: 'Scanning music…', progress: null,
      actions: [{ label: 'Stop', run() { canceled = true; abort.abort(); connection?.close(); } }],
    });
    const completed = [];
    const failed = [];
    try {
      connection = await stream('scan', { folders: selection }, abort.signal);
      if (canceled) return;
      const decoder = new TextDecoder();
      let pending = '';
      for (;;) {
        const chunk = await connection.read();
        if (!chunk) break;
        pending += decoder.decode(chunk, { stream: true });
        const lines = pending.split('\n');
        pending = lines.pop();
        for (const line of lines) {
          const event = JSON.parse(line);
          const folder = selection.find(item => item.id === event.id);
          if (!folder) throw { code: event.error };
          if (event.error || event.skipped) failed.push({ folder, code: event.error || event.skipped });
          if (event.done) {
            completed.push(folder.id);
            nodi.page.set('index', { id: folder.id, time: Date.now() }).catch(() => {});
          }
          if (!event.error) notice.update({ text: 'Scanning · ' + countText(event.count), detail: folder.path });
        }
      }
    } catch (error) {
      if (!canceled) problem(error, () => scan(selection));
    } finally {
      connection?.close();
      notice.close();
      scanning = false;
      changed();
      if (completed.length) await reload(completed);
      if (failed.length) {
        const retry = () => scan(failed.map(item => item.folder));
        problem(failed[0], retry, failed.map(item => item.folder.path).join(', '));
      }
    }
  }

  const picker = $('picker'), device = $('device'), dirs = $('dirs');
  let location, request;
  function pickerError(error, retry) {
    $('pick-error').hidden = false;
    $('pick-error').firstElementChild.textContent = message(error);
    $('pick-error').lastElementChild.onclick = retry;
  }
  async function browse(path, after) {
    request?.abort();
    const { signal } = request = new AbortController();
    const id = device.value;
    location = null;
    $('choose').disabled = true;
    $('up').disabled = !path;
    $('pick-error').hidden = true;
    $('path').textContent = path || 'Locations';
    $('path').title = path || '';
    if (!after) {
      dirs.replaceChildren();
      $('directories').scrollTop = 0;
    } else dirs.querySelector('ui-button')?.remove();
    const busy = el('ui-progress', null, { 'aria-label': 'Loading folders' });
    dirs.append(busy);
    try {
      if (!path) {
        const { home, roots } = await system(id, 'roots', {}, signal);
        if (signal.aborted) return;
        for (const root of new Set([home, ...roots])) {
          if (validLocation({ device: id, path: root })) {
            dirs.append(row(root === home ? 'Home' : root, null, icon(root === home ? 'house' : 'hard-drive'), () => browse(root)));
          }
        }
      } else {
        let more;
        do {
          const page = await system(id, 'list', { path, ...(after && { after }) }, signal);
          if (signal.aborted) return;
          for (const item of page.entries) {
            if (item.kind !== 'dir' || typeof item.name !== 'string') continue;
            const child = join(path, item.name);
            if (validLocation({ device: id, path: child })) dirs.append(row(item.name, null, icon('folder'), () => browse(child)));
          }
          after = page.entries.at(-1)?.name;
          more = page.more && after;
        } while (more && !dirs.querySelector('ui-list-item'));
        if (more) dirs.append(button('More folders', () => browse(path, after)));
        if (!dirs.querySelector('ui-list-item')) dirs.append(el('small', 'No subfolders'));
        location = { device: id, path };
        const exists = folders.some(folder => fileKey(folder) === fileKey(location));
        $('choose').disabled = exists;
        $('choose').textContent = exists ? 'Already added' : 'Add folder';
      }
    } catch (error) {
      if (!signal.aborted) pickerError(error, () => browse(path));
    } finally {
      busy.remove();
    }
  }
  function addFolder() {
    if (!devices.length) return problem({ code: ErrorCode.UNAVAILABLE }, load);
    device.replaceChildren(...devices.map(d => new Option(d.name + (d.self ? ' (This device)' : d.online ? '' : ' (Offline)'), d.id)));
    device.value = (devices.find(d => d.self) || devices[0]).id;
    picker.showModal();
    browse();
  }
  device.addEventListener('change', () => browse());
  $('up').onclick = () => {
    const path = $('path').textContent;
    browse(dirname(path) === path ? null : dirname(path));
  };
  $('choose').onclick = () => {
    if (!location) return;
    const folder = { ...location, id: randomId() };
    picker.close();
    save('folders', [...folders, folder]);
    scan([folder]);
  };
  picker.addEventListener('close', () => request?.abort());

  function edit(list, song) {
    const dialog = $('editor'), name = $('name'), target = $('target');
    const picking = !!song && playlists.size > 0;
    $('target-field').hidden = !picking;
    $('edit-error').hidden = true;
    target.replaceChildren(...[...playlists.values()].sort(byName).map(p => new Option(p.name, p.key)), new Option('New playlist…', 'new'));
    target.value = picking ? target.firstElementChild.value : 'new';
    name.value = list?.name || '';
    function update() {
      const creating = !picking || target.value === 'new';
      $('name-field').hidden = !creating;
      name.disabled = !creating;
      $('save').textContent = list ? 'Rename' : creating ? 'Create' : 'Add';
    }
    target.onchange = update;
    update();
    dialog.setAttribute('heading', list ? 'Rename playlist' : song ? 'Add to playlist' : 'New playlist');
    $('edit-form').onsubmit = event => {
      event.preventDefault();
      const existing = list || (picking ? playlists.get(target.value) : null);
      const title = name.disabled ? existing?.name : name.value.trim();
      if (!title) {
        $('edit-error').hidden = false;
        $('edit-error').textContent = name.disabled ? 'Choose a playlist.' : 'Enter a name.';
        return;
      }
      const tracks = existing?.tracks.slice() || [];
      if (song) tracks.push(ref(song));
      const saved = savePlaylist({ key: existing?.key || 'playlist.' + randomId(), name: title, tracks });
      dialog.close();
      if (song) saved.then(() => nodi.notices.show({ kind: 'done', text: 'Added to ' + title }), () => {});
    };
    dialog.showModal();
  }

  return {
    load, openIndex, scan, addFolder, label, playlists, edit, savePlaylist,
    deleteList: list => save(list.key, null),
    removeFolder(item) {
      save('folders', folders.filter(folder => folder.id !== item.id))
        .then(() => nodi.call('forget', item)).catch(() => {});
    },
    get folders() { return folders; },
    get songs() { return songs; },
    get songMap() { return songMap; },
    get scanning() { return scanning; },
    get loading() { return loading; },
  };
}
