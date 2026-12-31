import { ref } from '../shared.js';
import { $, MusicError, nodi, system } from './common.js';
import { capture } from './live.js';

const audio = $('audio');

export function browserPlayer({ update, position, ended, failed, playing, released }) {
  let serial = 0, loading = false, input, localURL;
  function pause() {
    serial++;
    loading = false;
    input?.stop();
    input = null;
    audio.pause();
    update();
  }

  function unload() {
    pause();
    audio.onerror = null;
    audio.removeAttribute('src');
    if (localURL) URL.revokeObjectURL(localURL);
    localURL = null;
    audio.load();
    position();
  }

  async function fail(attempt, error, song) {
    if (attempt !== serial) return;
    unload();
    const sequence = serial;
    if (song?.local && error.media) error = { code: MusicError.UNSUPPORTED };
    if (song && error.media) {
      try {
        await system(song.device, 'stat', { path: song.path }, undefined, false);
        error = { code: error.media === 2 ? MusicError.NETWORK : MusicError.UNSUPPORTED };
      } catch (cause) {
        error = cause;
      }
    }
    if (sequence === serial) failed(error, song);
  }

  async function play(song, live, offset = 0, resume = false) {
    if (!resume) unload();
    const attempt = ++serial;
    loading = true;
    update();
    try {
      if (live) {
        input = capture(live, audio.volume, error => fail(attempt, error));
        await input.ready;
      } else {
        if (!audio.hasAttribute('src')) {
          if (song.local) localURL = URL.createObjectURL(song.local);
          const url = localURL || await nodi.files.url(ref(song));
          if (attempt !== serial) return false;
          audio.src = url;
          if (offset) audio.currentTime = offset;
        }
        audio.onerror = () => {
          if (audio.error) fail(attempt, { media: audio.error.code }, song);
        };
      }
      if (attempt !== serial) return false;
      await nodi.page.set('playing', { id: nodi.window.id, serial: attempt });
      if (attempt !== serial) return false;
      playing();
      if (!live) await audio.play();
      if (attempt !== serial) return false;
      loading = false;
      update();
      return true;
    } catch (error) {
      await fail(attempt, error.name === 'NotAllowedError' ? { code: MusicError.AUTOPLAY } :
        audio.error ? { media: audio.error.code } : error, live ? null : song);
      return false;
    }
  }

  for (const event of ['loadedmetadata', 'durationchange', 'timeupdate', 'progress']) audio.addEventListener(event, position);
  audio.onpause = audio.onplay = update;
  audio.onended = ended;
  nodi.page.subscribe(({ key, value }) => {
    if (key === 'playing' && value?.id !== nodi.window.id) {
      pause();
      released();
    }
  });

  return {
    play, pause, unload,
    get active() { return loading || !!input || !audio.paused; },
    get resumable() { return audio.hasAttribute('src') && !audio.error && !audio.ended; },
    get time() { return audio.currentTime; },
    get duration() { return Number.isFinite(audio.duration) ? audio.duration : 0; },
    get buffered() {
      let end = 0;
      for (let i = 0; i < audio.buffered.length; i++) {
        if (audio.buffered.start(i) <= audio.currentTime) end = audio.buffered.end(i);
      }
      return end;
    },
    seek(value) { audio.currentTime = value; },
    setVolume(value) {
      audio.volume = value;
      input?.setVolume(value);
    },
  };
}
