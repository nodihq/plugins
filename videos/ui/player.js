import { failure, files, time } from './files.js';
import { finished } from './history.js';
import { subtitles } from './subtitles.js';

const byId = id => document.getElementById(id);
const clamp = (value, min, max) => Math.min(max, Math.max(min, value));

function label(button, title, shortcut, icon) {
  button.title = `${title} (${shortcut})`;
  button.setAttribute('aria-label', title);
  button.querySelector('ui-icon').name = icon;
}

export function createPlayer(nodi, history, { onFolder, onOpen }) {
  const player = byId('player');
  const video = player.querySelector('video');
  const play = byId('play');
  const seek = byId('seek');
  const mute = byId('mute');
  const volume = byId('volume');
  const speed = byId('speed');
  const fullscreen = byId('fullscreen');
  const previous = byId('previous');
  const next = byId('next');
  const restart = byId('restart');
  const captions = subtitles(nodi, video);
  let current;
  let folder;
  let index = -1;
  let idleTimer, restartTimer, clickTimer;
  let dragging = false;
  let keyboard = false;

  function wake() {
    clearTimeout(idleTimer);
    if (player.classList.contains('idle')) {
      player.classList.remove('idle');
      captions.place();
    }
    idleTimer = setTimeout(() => {
      if (video.paused || dragging || captions.dialog.open || player.querySelector('.overlay :active')) return;
      if (keyboard && (player.shadowRoot.activeElement || document.activeElement?.closest('.overlay'))) return;
      player.classList.add('idle');
      captions.place();
    }, 3000);
  }

  function status(message, retry = false) {
    byId('status').hidden = !message;
    byId('reason').textContent = message;
    byId('retry-video').hidden = !retry;
  }

  function save() {
    if (!current?.ready || current.file.local || current.last === video.currentTime) return;
    current.last = video.currentTime;
    history.remember(current.file, video.currentTime, video.duration);
  }

  function release() {
    save();
    current?.controller.abort();
    if (current?.url) URL.revokeObjectURL(current.url);
    current = null;
    clearTimeout(clickTimer);
    clearTimeout(idleTimer);
    clearTimeout(restartTimer);
    restart.hidden = true;
    dragging = false;
    keyboard = false;
    if (captions.dialog.open) captions.dialog.close();
    captions.setFiles('', []);
    video.pause();
    video.removeAttribute('src');
    video.load();
  }

  function setFolder(contents) {
    folder = contents;
    index = folder && current ? folder.videos.findIndex(f => f.path === current.file.path) : -1;
    previous.disabled = index <= 0;
    next.disabled = index < 0 || index >= folder.videos.length - 1;
    if (current && folder) captions.setFiles(current.file.name, folder.subtitles);
  }

  async function open(file, contents, remaining) {
    release();
    const session = { file, remaining, controller: new AbortController(), ready: false, last: 0 };
    current = session;
    byId('name').textContent = file.name;
    previous.hidden = next.hidden = byId('captions').hidden = byId('download').hidden = !!file.local;
    onOpen(file);
    wake();
    status('Opening…');
    play.disabled = true;
    label(play, 'Play', 'K', 'play');
    seek.disabled = true;
    seek.value = seek.buffered = 0;
    showTime(0);
    byId('duration').textContent = '0:00';
    setFolder(contents);
    try {
      if (file.local) session.url = URL.createObjectURL(file.local);
      const url = session.url || await nodi.files.url({ device: file.device, path: file.path });
      if (current !== session) return;
      video.src = url;
      video.playbackRate = Number(speed.value);
      play.disabled = false;
      tryPlay();
      if (!file.local && !contents) onFolder(file);
    } catch (error) {
      if (current === session) status(failure(error, 'Couldn’t open this video.'), true);
    }
  }

  async function diagnose() {
    const session = current;
    if (!session || session.failed) return;
    session.failed = true;
    save();
    session.ready = false;
    play.disabled = seek.disabled = true;
    restart.hidden = true;
    wake();
    if (session.file.local) {
      const nextFile = session.remaining?.next().value;
      if (nextFile) return open(nextFile, null, session.remaining);
      return status('This browser doesn’t support this video format or codec.');
    }
    const { device, path } = session.file;
    const network = video.error?.code === MediaError.MEDIA_ERR_NETWORK;
    try {
      await files(nodi, device, 'stat', { path }, session.controller.signal, false);
      if (session !== current) return;
      if (network) status('The video connection was interrupted.', true);
      else status('This browser doesn’t support this video format or codec.');
    } catch (error) {
      if (session === current) status(failure(error, 'Couldn’t read this video.'), true);
    }
  }

  async function tryPlay() {
    const session = current;
    try {
      await video.play();
    } catch (error) {
      if (session !== current || error.name === 'AbortError') return;
      if (error.name === 'NotAllowedError') status('Press Play to start.');
      else diagnose();
    }
  }

  function toggle() {
    if (play.disabled) return;
    if (video.paused) tryPlay();
    else video.pause();
  }

  function durationChanged() {
    const duration = video.duration;
    if (!current || current.failed || !Number.isFinite(duration) || duration <= 0) return;
    seek.disabled = false;
    seek.max = duration;
    byId('duration').textContent = time(duration);
    if (current.ready) return;
    current.ready = true;
    if (current.file.local) return;
    const record = history.get(current.file);
    if (record?.position > 0 && !finished(record) && record.position < duration * 0.95) {
      video.currentTime = record.position;
      current.last = record.position;
      restart.hidden = false;
      restartTimer = setTimeout(() => { restart.hidden = true; }, 10000);
    }
  }

  function showTime(value) {
    const text = time(value);
    byId('elapsed').textContent = text;
    seek.setAttribute('aria-valuetext', text);
  }

  function buffered() {
    const ranges = video.buffered;
    let end = 0;
    for (let i = 0; i < ranges.length; i++) {
      if (ranges.start(i) <= video.currentTime && ranges.end(i) >= video.currentTime) end = ranges.end(i);
    }
    seek.buffered = end;
  }

  function jump(seconds) {
    if (!current?.ready) return;
    restart.hidden = true;
    video.currentTime = clamp(seconds, 0, video.duration);
  }

  function setVolume(value) {
    video.volume = clamp(value, 0, 1);
    video.muted = false;
  }

  function toggleMute() {
    if (video.volume === 0) setVolume(1);
    else video.muted = !video.muted;
  }

  async function toggleFullscreen() {
    try {
      // Only the player and its SDK notices are visible during playback.
      if (document.fullscreenElement) await document.exitFullscreen();
      else await document.body.requestFullscreen();
    } catch {
      nodi.notices.show({ kind: 'error', text: 'Full screen isn’t available.' });
    }
  }

  video.addEventListener('error', () => {
    if (video.error) diagnose();
  });
  video.addEventListener('loadedmetadata', durationChanged);
  video.addEventListener('durationchange', durationChanged);
  video.addEventListener('play', () => {
    if (!current || video.paused) return;
    label(play, 'Pause', 'K', 'pause');
    wake();
  });
  video.addEventListener('playing', () => {
    if (current) current.remaining = null;
    if (current && !current.failed) status('');
  });
  video.addEventListener('waiting', () => {
    if (current && !current.failed && !video.paused) status('Buffering…');
  });
  video.addEventListener('pause', () => {
    if (!video.paused) return;
    label(play, 'Play', 'K', 'play');
    if (!current) return;
    if (!current.failed) status('');
    save();
    wake();
  });
  video.addEventListener('ended', save);
  video.addEventListener('progress', buffered);
  video.addEventListener('timeupdate', () => {
    if (!current?.ready || dragging || seek.matches(':active')) return;
    seek.value = video.currentTime;
    showTime(video.currentTime);
    buffered();
  });
  video.addEventListener('seeked', () => {
    if (video.paused) save();
  });
  video.addEventListener('volumechange', () => {
    const silent = video.muted || video.volume === 0;
    label(mute, silent ? 'Unmute' : 'Mute', 'M', silent ? 'volume-x' : 'volume-2');
    volume.value = video.muted ? 0 : video.volume;
  });
  setInterval(save, 5000);

  seek.addEventListener('input', () => {
    dragging = true;
    showTime(Number(seek.value));
  });
  seek.addEventListener('change', () => {
    dragging = false;
    jump(Number(seek.value));
    wake();
  });
  seek.addEventListener('pointercancel', () => { dragging = false; });
  seek.addEventListener('pointerup', () => { dragging = false; });
  volume.addEventListener('input', () => setVolume(Number(volume.value)));
  function setRate() {
    video.defaultPlaybackRate = video.playbackRate = Number(speed.value);
  }
  speed.addEventListener('change', setRate);
  mute.addEventListener('click', toggleMute);
  play.addEventListener('click', toggle);
  previous.addEventListener('click', () => open(folder.videos[index - 1], folder));
  next.addEventListener('click', () => open(folder.videos[index + 1], folder));
  byId('retry-video').addEventListener('click', () => open(current.file, folder));
  restart.addEventListener('click', () => {
    jump(0);
    save();
    tryPlay();
  });
  video.addEventListener('click', event => {
    clearTimeout(clickTimer);
    if (event.detail < 2) clickTimer = setTimeout(toggle, 220);
  });
  video.addEventListener('dblclick', () => {
    clearTimeout(clickTimer);
    toggleFullscreen();
  });
  fullscreen.addEventListener('click', toggleFullscreen);
  document.addEventListener('fullscreenchange', () => {
    const full = !!document.fullscreenElement;
    label(fullscreen, full ? 'Exit full screen' : 'Full screen', 'F', full ? 'minimize-2' : 'maximize-2');
    wake();
  });
  for (const event of ['pointermove', 'pointerdown', 'pointerup']) {
    player.addEventListener(event, () => {
      keyboard = false;
      wake();
    });
  }
  captions.dialog.addEventListener('close', wake);
  player.addEventListener('focusin', wake);
  document.addEventListener('keydown', event => {
    if (!current || captions.dialog.open || event.altKey || event.ctrlKey || event.metaKey ||
        event.defaultPrevented || event.target.closest('.nodi-notice-stack')) return;
    if (event.key === 'Tab') keyboard = true;
    wake();
    const key = event.key.toLowerCase();
    if (keyboard && event.target.closest('ui-select') && (key.startsWith('arrow') || key === ' ' || /^\d$/.test(key))) return;
    if (keyboard && event.target.closest('ui-slider') && key.startsWith('arrow')) return;
    if (keyboard && event.composedPath().some(node => node.localName === 'ui-button') && key === ' ') return;
    switch (key) {
      case ' ': case 'k': if (!event.repeat) toggle(); break;
      case 'arrowleft': jump(video.currentTime - 5); break;
      case 'arrowright': jump(video.currentTime + 5); break;
      case 'j': jump(video.currentTime - 10); break;
      case 'l': jump(video.currentTime + 10); break;
      case 'arrowup': setVolume(video.volume + 0.05); break;
      case 'arrowdown': setVolume(video.volume - 0.05); break;
      case 'm': if (!event.repeat) toggleMute(); break;
      case 'f': if (!event.repeat) toggleFullscreen(); break;
      case '<': case '>':
        speed.value = clamp(Number(speed.value) + (key === '>' ? 0.25 : -0.25), 0.5, 2);
        setRate();
        break;
      default:
        if (!/^\d$/.test(key)) return;
        jump(video.duration * Number(key) / 10);
    }
    event.preventDefault();
  });

  return { open, release, setFolder };
}
