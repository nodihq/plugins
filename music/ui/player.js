import { ErrorCode } from '/sdk/nodi.js';
import { fileKey, ref } from '../shared.js';
import { $, message, MusicError, nodi, problem } from './common.js';
import { tile, discard } from './art.js';
import { browserPlayer } from './browser.js';
import { playbackMemory } from './session.js';
import { liveSource, sourcePort } from './live.js';
import { control, fileSource, follow, outputPicker, prepareWatch, recorderError, request } from './recorder.js';

const seek = $('seek'), volume = $('volume'), media = navigator.mediaSession;
const modes = ['off', 'all', 'one'];
function time(value) {
  const sec = Math.max(0, Math.floor(value) || 0);
  return Math.floor(sec / 60) + ':' + String(sec % 60).padStart(2, '0');
}
const sameInput = (a, b) => a && b && a.device === b.device && (a.input || '') === (b.input || '');

export function createPlayer(changed, resolve) {
  let missing = [];
  let original = [], queue = [], current = null;
  let shuffle = false, repeat = 'off', level = 1, offset = 0, failures = 0;
  let issue, owner = false, dragging = false, adjusting = false;
  let pendingSeek, pendingLevel;
  let output = null, remote, state, stopWatch, timer, offline = false, busy = false;
  let port, live, startingLive, restoring, editing;
  const picker = outputPicker(switchOutput);
  const memory = playbackMemory(() => remote || restoring);
  const browser = browserPlayer({
    update, position, failed, ended: () => move(1, true),
    playing() { setMedia(true); showSong(); },
    released() { setMedia(false); },
  });
  const locked = () => busy || offline || !!(remote && !state);
  const active = () => remote ? ['playing', 'loading'].includes(state?.state) : browser.active;
  const duration = () => remote ? state?.duration || 0 : browser.duration;
  function elapsed() {
    if (!remote) return browser.time || offset;
    const delta = !offline && state?.state === 'playing' ? (performance.now() - state.received) / 1000 : 0;
    const value = (state?.position || 0) + delta;
    return duration() ? Math.min(value, duration()) : value;
  }

  function update() {
    const label = active() ? 'Pause' : 'Play';
    const disabled = locked();
    $('output').disabled = busy;
    $('play').disabled = disabled || !(live || queue.length);
    $('play').title = label;
    $('play').setAttribute('aria-label', label);
    $('play').firstElementChild.setAttribute('name', label.toLowerCase());
    $('listen').hidden = !port || !!live;
    $('listen').disabled = disabled;
    $('listen').textContent = port ? 'Play live · ' + port.label : '';
    $('prev').disabled = $('next').disabled = disabled || !!live || !current;
    $('shuffle').disabled = $('repeat').disabled = disabled || !!live;
    $('shuffle').setAttribute('aria-pressed', String(shuffle));
    $('repeat').setAttribute('aria-pressed', String(repeat !== 'off'));
    $('repeat').title = 'Repeat ' + repeat;
    $('repeat').setAttribute('aria-label', $('repeat').title);
    $('repeat').lastElementChild.hidden = repeat !== 'one';
    volume.disabled = disabled;
    if (!adjusting && pendingLevel == null && !volume.matches(':active')) volume.value = level;
    if (owner && media) media.playbackState = active() ? 'playing' : 'paused';
    position();
  }

  function position() {
    const total = duration(), value = elapsed();
    if (!remote && browser.time > 1) failures = 0;
    seek.disabled = locked() || !!live || !total;
    if (!dragging && pendingSeek == null && !seek.matches(':active')) {
      if (Number(seek.max) !== (total || 1)) seek.max = total || 1;
      seek.value = value;
      $('elapsed').textContent = time(value);
      seek.setAttribute('aria-valuetext', time(value));
    }
    $('duration').textContent = time(total);
    seek.setAttribute('buffered', String(remote ? 0 : browser.buffered));
    if (owner && total && media?.setPositionState) {
      media.setPositionState({ duration: total, position: Math.min(value, total), playbackRate: 1 });
    }
  }

  function showSong() {
    const song = live ? null : current;
    const title = live?.label ?? song?.title ?? 'Nothing playing';
    const artist = live ? 'Live audio' : song?.artist ?? '';
    $('title').textContent = $('title').title = title;
    $('artist').textContent = offline ? 'Can’t reach ' + output.label : artist;
    $('artist').title = $('artist').textContent;
    discard($('artwork'));
    $('artwork').replaceChildren(tile(song?.artSource || song));
    if (owner && media && window.MediaMetadata) {
      media.metadata = new MediaMetadata({ title, artist, album: song?.album || '' });
    }
    if (song?.lookup) lookup(song);
    update();
    changed();
  }

  async function lookup(song) {
    if (!song.lookup) return;
    song.lookup = false;
    try {
      const tags = await nodi.call('tags', ref(song), { prompt: false });
      Object.assign(song, tags, { standalone: true });
      if (song === current) showSong();
      else changed();
    } catch { /* Keep the filename when tags are unavailable. */ }
  }

  async function readTags(songs) {
    for (const song of songs) {
      if (!original.includes(song)) return;
      if (song.lookup) await lookup(song);
    }
  }

  function report(text, retry) {
    issue?.close();
    const notice = nodi.notices.show({
      kind: 'error', text,
      actions: retry ? [{ label: 'Try again', run() { notice.close(); retry(); } }] : [],
    });
    issue = notice;
  }

  function failed(error, song) {
    if (remote) {
      setMedia(false);
      return report(song ? message(error) : recorderError(error), () => switchOutput(null));
    }
    if (!song) return report(recorderError(error), live ? resume : null);
    issue?.close();
    const stop = [MusicError.AUTOPLAY, ErrorCode.CANCELED, ErrorCode.DENIED, ErrorCode.LOGIN_REQUIRED].includes(error.code) ||
      ++failures >= Math.min(3, queue.length);
    const retry = () => queue.includes(song) ? select(song) : start([song]);
    issue = problem(error, error.code === MusicError.UNSUPPORTED ? null : retry, song.title);
    if (!stop) move(1, true, true);
  }

  function remember() {
    const dropped = original.filter(song => song.local).map(song => song.title);
    if (dropped.length) missing = [];
    const value = { output, session: remote?.session || null, dropped: dropped.length ? dropped : missing };
    nodi.window.setSession(value).catch(() => {});
  }

  function detach() {
    stopWatch?.();
    clearInterval(timer);
    stopWatch = remote = state = editing = null;
    offline = dragging = adjusting = false;
    pendingSeek = pendingLevel = null;
  }

  function finish() {
    if (remote) memory.save(output, null, { previous: remote.session });
    detach();
    if (!live) current = null;
    else live = port;
    offset = 0;
    picker.select(output);
    remember();
    setMedia(false);
    showSong();
  }

  function attach(session, prepared) {
    remote = { device: output.device, session };
    let skipped, access;
    const stopFollowing = follow(remote, {
      update: snapshot, ended: finish,
      error(text, systemAccessOff) {
        if (systemAccessOff) {
          if (access) return;
          access = nodi.notices.show({ kind: 'error', text, onClose() { access = null; } });
          return;
        }
        if (skipped) return skipped.update({ text });
        issue?.close();
        issue = skipped = nodi.notices.show({ kind: 'error', text, onClose() { skipped = null; } });
      },
      recovered() { access?.close(); },
      offline() {
        if (offline) return;
        offline = true;
        dragging = adjusting = false;
        setMedia(false);
        picker.select(output, true);
        showSong();
      },
    }, prepared);
    stopWatch = () => {
      stopFollowing();
      access?.close();
    };
    timer = setInterval(() => { if (active() && !offline && !live) position(); }, 250);
  }

  function snapshot(next, list) {
    const source = next.source;
    const redraw = !state || offline || list || state.source.index !== source.index;
    if (offline || output.output !== next.output) {
      if (output.output !== next.output) {
        output = { ...output, output: next.output, label: picker.label(output.device, next.output) };
        memory.save(output, remote.session);
      }
      offline = false;
      picker.select(output);
      remember();
    }
    if (pendingSeek && (redraw || pendingSeek.sent || Math.abs(next.position - pendingSeek.value) < 2)) pendingSeek = null;
    if (pendingLevel && (redraw || pendingLevel.sent || Math.abs(next.volume - pendingLevel.value) < 0.005)) pendingLevel = null;
    state = next;
    if (redraw && !owner && nodi.window.selected) setMedia(true);
    level = state.volume;
    browser.setVolume(level);
    if (source.type === 'files') {
      live = null;
      if (list) {
        editing = null;
        // The device reports only paths. Keep browser files at the end
        // so switching back to this browser can play them.
        const local = original.filter(song => song.local);
        const known = new Map(original.filter(song => !song.local).map(song => [fileKey(song), song]));
        original = list.items.map(item => {
          const key = fileKey(item), song = known.get(key);
          known.delete(key);
          return song || { ...resolve(item) };
        });
        queue = list.order.map(i => original[i]);
        original.push(...local);
        queue.push(...local);
      }
      current = original[source.index];
      shuffle = source.shuffle;
      repeat = source.repeat;
    } else {
      live = sameInput(port, source) ? port : { ...source, label: sameInput(live, source) ? live.label : 'Live audio' };
    }
    if (redraw) showSong();
    else update();
  }

  async function send(action, fields, retry) {
    if (!remote || locked()) return false;
    const target = remote;
    try {
      await control(target, action, fields);
      return target === remote;
    } catch (error) {
      if (target === remote) {
        report(recorderError(error), () => {
          if (target !== remote) return;
          if (retry) retry();
          else send(action, fields);
        });
        if (action === 'seek') pendingSeek = null;
        if (action === 'volume') pendingLevel = null;
        update();
      }
      return false;
    }
  }

  function stop(target) {
    if (!target) return;
    control(target, 'stop').catch(error => {
      if (error.code !== ErrorCode.NOT_FOUND) report('Couldn’t stop playback on the previous device.', () => stop(target));
    });
  }

  function truncated(source, songs) {
    if (source.items.length < songs.length) {
      nodi.notices.show({ kind: 'done', text: 'The queue was shortened to fit on this device.' });
    }
  }

  async function playOn(target, songs, index, at, input, retry) {
    if (locked()) return;
    const requested = songs;
    const local = input ? [] : songs.filter(song => song.local);
    if (local.length) {
      const next = songs.slice(index).find(song => !song.local) ||
        (repeat === 'all' && songs.find(song => !song.local));
      report('Skipped songs that can only play in this browser.');
      if (!next) {
        picker.select(output);
        return;
      }
      if (songs[index] !== next) at = 0;
      songs = songs.filter(song => !song.local);
      index = songs.indexOf(next);
    }
    const source = input ? liveSource(input) : fileSource(songs, index, at, shuffle, repeat);
    busy = true;
    startingLive = input;
    update();
    changed();
    let prepared;
    try {
      prepared = await prepareWatch(target.device);
      if (input && input !== startingLive) return;
      const { session } = await request(target.device, 'play', { output: target.output, volume: level, source });
      if (input && input !== startingLive) {
        stop({ device: target.device, session });
        return;
      }
      const old = remote;
      detach();
      browser.unload();
      setMedia(false);
      if (old && (old.device !== target.device || output.output !== target.output)) stop(old);
      output = target;
      offset = 0;
      live = input;
      if (!input) {
        truncated(source, songs);
        original = songs.slice(index - source.index, index - source.index + source.items.length);
        original.push(...local);
        queue = original.slice();
        current = original[source.index];
      }
      attach(session, prepared);
      prepared = null;
      memory.save(output, session);
      remember();
      showSong();
    } catch (error) {
      report(recorderError(error), retry || (() => {
        if (!input || input === live || input === port) playOn(target, requested,
          input ? 0 : requested.indexOf(songs[index]), at, input);
      }));
    } finally {
      prepared?.close();
      startingLive = null;
      busy = false;
      picker.select(output, offline);
      update();
      changed();
    }
  }

  async function switchOutput(target) {
    if (busy || (target && locked())) return picker.select(output, offline);
    if (target && target.device === output?.device && remote) {
      if (await send('output', { output: target.output }, () => switchOutput(target))) {
        output = target;
        memory.save(output, remote.session);
        remember();
      }
      picker.select(output, offline);
      return;
    }
    const at = live ? 0 : elapsed();
    if (target && active()) return playOn(target, original, original.indexOf(current), at, live, () => switchOutput(target));
    const old = remote;
    if (!target && old && active() && (current || live)) {
      busy = true;
      update();
      const ok = await browser.play(live ? null : current, live, at);
      busy = false;
      if (!ok && !offline) {
        picker.select(output);
        update();
        return;
      }
      offset = 0;
    } else {
      offset = at;
      browser.unload();
      setMedia(false);
    }
    if (!target && output) memory.save(output, null, { previous: old?.session || '', clear: true });
    if (target && (old || output)) memory.save(target);
    detach();
    stop(old);
    output = target;
    picker.select(output);
    remember();
    showSong();
  }

  function order(first) {
    queue = original.slice();
    if (shuffle) {
      if (first) queue.splice(queue.indexOf(first), 1);
      for (let i = queue.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [queue[i], queue[j]] = [queue[j], queue[i]];
      }
      if (first) queue.unshift(first);
    }
  }

  function start(songs, index) {
    if (locked() || !songs.length) return;
    const copy = songs.map(song => ({ ...song }));
    if (output) return playOn(output, copy, index ?? 0, 0, null);
    original = copy;
    remember();
    order(original[index]);
    select(original[index] || queue[0]);
  }
  function select(song) {
    if (locked() || !original.includes(song)) return;
    failures = 0;
    issue?.close();
    if (remote && !live) {
      if (song.local) return report('Skipped songs that can only play in this browser.');
      return send('jump', { index: original.indexOf(song) });
    }
    if (output) return playOn(output, original, original.indexOf(song), 0, null);
    live = null;
    current = song;
    offset = 0;
    showSong();
    browser.play(song);
  }
  function move(step, auto = false, failed = false) {
    if (live || !current || (locked() && !auto)) return;
    if (remote) return send(step < 0 ? 'previous' : 'next');
    if (!failed) failures = 0;
    let i = queue.indexOf(current) + step;
    if (auto && !failed && repeat === 'one') i = queue.indexOf(current);
    if (i >= queue.length || i < 0) {
      if (repeat === 'all' && (!failed || queue.length > 1)) i = (i + queue.length) % queue.length;
      else {
        if (step < 0) jump(0);
        if (auto) browser.pause();
        return;
      }
    }
    if (output) return select(queue[i]);
    current = queue[i];
    offset = 0;
    showSong();
    browser.play(current);
  }

  async function replace(songs, playing, retry) {
    if (editing) return report('The queue is still updating.', retry);
    const source = fileSource(songs, songs.indexOf(playing), 0, shuffle, repeat);
    const { items, index } = source;
    const change = editing = items;
    if (!await send('queue', { items, index }, retry)) {
      if (editing === change) editing = null;
      return false;
    }
    if (editing === change && items.length === original.filter(song => !song.local).length &&
        items.every((item, i) => fileKey(item) === fileKey(original[i]))) editing = null;
    truncated(source, songs);
    return source.items.length - source.index === songs.length - songs.indexOf(playing);
  }

  async function enqueue(songs) {
    if (locked() || !songs.length) return;
    const added = songs.map(song => ({ ...song }));
    if (remote && !live && !added[0].local) {
      const paths = original.filter(song => !song.local);
      if (!await replace([...paths, ...added], current, () => enqueue(songs))) return;
    } else {
      original.push(...added);
      queue.push(...added);
      remember();
      update();
      changed();
      readTags(added);
      if (output && added[0].local) return report('Skipped songs that can only play in this browser.');
    }
    nodi.notices.show({ kind: 'done', text: 'Added to queue' });
  }

  async function remove(song) {
    const i = queue.indexOf(song);
    if (locked() || i < 0) return;
    const songs = original.filter(s => s !== song);
    const next = current === song ? queue[i + 1] || songs[0] || null : current;
    if (remote && !live && !song.local) {
      const paths = songs.filter(s => !s.local);
      if (paths.length) return replace(paths, next.local ? paths[0] : next, () => remove(song));
      if (!await send('stop') && remote) return;
    }
    original = songs;
    queue.splice(i, 1);
    remember();
    if (current === song) {
      const playing = !live && browser.active;
      if (!live) browser.unload();
      current = next;
      offset = 0;
      if (playing && current) select(current);
      else showSong();
    } else {
      update();
      changed();
    }
  }

  function listen(source) {
    if (!source || locked()) return;
    if (output) return playOn(output, null, 0, 0, source);
    live = source;
    showSong();
    browser.play(null, live);
  }
  function sourceChanged(next, sameSender) {
    if (sameSender && sameInput(next, port)) {
      Object.assign(port, next);
      showSong();
      return;
    }
    if (!port && sameInput(live, next)) {
      live = port = next;
      showSong();
      return;
    }
    startingLive = null;
    port = next;
    if (live) {
      const old = remote;
      if (old) memory.save(output, null, { previous: old.session });
      detach();
      browser.unload();
      setMedia(false);
      stop(old);
      remember();
      picker.select(output);
      live = next;
    } else if (!remote && !current) live = next;
    showSong();
  }

  function pause() {
    if (locked()) return;
    if (remote) return send('pause');
    browser.pause();
  }
  function resume() {
    if (locked() || active()) return;
    failures = 0;
    issue?.close();
    if (remote) return send('resume');
    if (live) return listen(live);
    current ||= queue[0];
    if (!current) return;
    if (output) return playOn(output, original, original.indexOf(current), offset, null);
    showSong();
    browser.play(current, null, offset, browser.resumable);
    offset = 0;
  }
  function toggle() {
    if (active()) pause();
    else resume();
  }
  function jump(t) {
    if (locked() || live || !duration()) return;
    const value = Math.max(0, Math.min(duration(), t));
    if (remote) {
      const pending = pendingSeek = { value };
      seek.value = value;
      $('elapsed').textContent = time(value);
      return send('seek', { position: value }).then(() => { pending.sent = true; });
    }
    browser.seek(value);
  }
  function setVolume(value) {
    if (locked()) return;
    if (remote) {
      const pending = pendingLevel = { value };
      return send('volume', { volume: value }).then(() => { pending.sent = true; });
    }
    level = value;
    browser.setVolume(level);
    volume.value = level;
  }

  $('listen').onclick = () => listen(port);
  $('play').onclick = toggle;
  $('prev').onclick = () => move(-1);
  $('next').onclick = () => move(1);
  $('shuffle').onclick = () => {
    if (remote) return send('mode', { shuffle: !shuffle });
    shuffle = !shuffle;
    order(current);
    update();
    changed();
  };
  $('repeat').onclick = () => {
    const next = modes[(modes.indexOf(repeat) + 1) % modes.length];
    if (remote) return send('mode', { repeat: next });
    repeat = next;
    update();
  };
  volume.addEventListener('input', () => {
    if (remote) adjusting = true;
    else setVolume(Number(volume.value));
  });
  volume.addEventListener('change', () => {
    adjusting = false;
    if (remote) setVolume(Number(volume.value));
  });
  seek.addEventListener('input', () => {
    dragging = true;
    $('elapsed').textContent = time(Number(seek.value));
  });
  seek.addEventListener('change', () => {
    dragging = false;
    jump(Number(seek.value));
  });
  window.addEventListener('pagehide', () => {
    detach();
    browser.unload();
    setMedia(false);
  });
  document.addEventListener('keydown', event => {
    if (event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey ||
        $('picker').open || $('editor').open || event.target.closest('ui-input,ui-select,ui-cascader,ui-slider,ui-menu-button,ui-tab,input,button')) return;
    const controls = {
      ' ': toggle, ArrowLeft: () => jump(elapsed() - 5), ArrowRight: () => jump(elapsed() + 5),
      ArrowUp: () => setVolume(Math.min(1, level + 0.05)), ArrowDown: () => setVolume(Math.max(0, level - 0.05)),
    };
    if (!Object.hasOwn(controls, event.key)) return;
    event.preventDefault();
    if (!event.repeat || event.key !== ' ') controls[event.key]();
  }, true);

  function setMedia(enabled) {
    if (!media?.setActionHandler || enabled === owner) return;
    const handlers = {
      play: resume, pause, previoustrack: () => move(-1), nexttrack: () => move(1),
      seekto: e => jump(e.seekTime), seekforward: e => jump(elapsed() + (e.seekOffset || 5)),
      seekbackward: e => jump(elapsed() - (e.seekOffset || 5)),
      stop() { pause(); jump(0); },
    };
    try {
      media.setActionHandler('pause', enabled ? pause : null);
      owner = enabled;
    } catch { return; }
    for (const [action, handler] of Object.entries(handlers)) {
      if (action === 'pause') continue;
      try {
        media.setActionHandler(action, enabled ? handler : null);
      } catch { /* Optional media key. */ }
    }
    if (!owner) {
      media.metadata = null;
      media.playbackState = 'none';
      media.setPositionState?.();
    }
  }

  async function init(files) {
    const saved = await nodi.window.getSession().catch(() => null);
    if (saved?.dropped?.length) {
      missing = saved.dropped;
      $('redrop').hidden = false;
      $('redrop').title = missing.join(', ');
    }
    if (!saved) remember();
    if (saved?.output && saved.session) restoring = { device: saved.output.device, session: saved.session };
    sourcePort(sourceChanged);
    // A new file-manager window has its own explicit queue.
    if (files && !saved?.output) {
      original = files.map(resolve);
      queue = original.slice();
      remember();
      if (!saved) select(queue[0]);
      readTags(queue);
      changed();
    }
    const initial = output;
    const available = await picker.init();
    let target = saved?.output, session = saved?.session;
    if (available && !saved && !files) {
      const last = await memory.recent().catch(() => null);
      if (last) {
        target = { device: last.device, output: last.output, label: picker.label(last.device, last.output) };
        session = last.session;
      }
    }
    restoring = null;
    if (output !== initial || busy || browser.active || (!files && queue.length)) {
      remember();
      return;
    }
    if (available && typeof target?.device === 'string' && typeof target.output === 'string' && typeof target.label === 'string') {
      output = target;
      picker.select(output);
      if (typeof session === 'string' && session) {
        live = null;
        attach(session);
      }
    }
    if (files && !remote && !original.length) {
      original = files.map(resolve);
      queue = original.slice();
      readTags(queue);
    }
    remember();
    update();
    changed();
  }
  update();
  return {
    init, start, select, enqueue, remove, lookup,
    get locked() { return locked(); },
    get queue() { return queue; },
    get current() { return live ? null : current; },
  };
}
