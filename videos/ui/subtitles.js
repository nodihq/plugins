import { ErrorCode } from '/sdk/nodi.js';
import { failure, VideosError } from './files.js';

async function readBytes(nodi, { device, path }, signal) {
  const stream = await nodi.devices.open({
    capability: `plugin.${nodi.app.id}`, version: 1,
    operation: 'subtitles', input: { device, path }, signal,
  }).catch(error => {
    if ([ErrorCode.NOT_FOUND, ErrorCode.UNAVAILABLE].includes(error.code)) throw { code: VideosError.LOCAL_BACKEND };
    throw error;
  });
  const cancel = () => stream.close();
  signal.addEventListener('abort', cancel, { once: true });
  try {
    signal.throwIfAborted();
    const chunks = [];
    for (;;) {
      const bytes = await stream.read();
      if (bytes === null) break;
      chunks.push(bytes);
    }
    const data = new Uint8Array(await new Blob(chunks).arrayBuffer());
    if (data[0] === 1) throw { code: ErrorCode.SYSTEM_ACCESS_OFF };
    return data.subarray(1);
  } finally {
    signal.removeEventListener('abort', cancel);
    stream.close();
  }
}

function decode(bytes) {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    const [a, b] = bytes;
    const encoding = a === 0xff && b === 0xfe ? 'utf-16le'
      : a === 0xfe && b === 0xff ? 'utf-16be' : 'gb18030';
    return new TextDecoder(encoding, { fatal: true }).decode(bytes);
  }
}

function timestamp(text) {
  const match = /^(?:(\d+):)?(\d{1,2}):([0-5]\d)[,.](\d{1,3})$/.exec(text);
  if (!match) return NaN;
  return Number(match[1] || 0) * 3600 + Number(match[2]) * 60 +
    Number(match[3]) + Number('0.' + match[4]);
}

// VTTCue interprets its own markup, including voice tags and timestamps.
function clean(text) {
  return text.replace(/<[^<>]*>|</g, tag => {
    if (tag === '<') return '&lt;';
    return /^<\/?[bi]>$/i.test(tag) ? tag.toLowerCase() : '';
  });
}

function parse(text) {
  const cues = [];
  for (const block of text.replace(/\r\n?/g, '\n').split(/\n[ \t]*\n+/)) {
    const lines = block.trim().split('\n');
    if (/^(?:WEBVTT|NOTE|STYLE|REGION)(?:\s|$)/.test(lines[0])) continue;
    const index = lines[0].includes('-->') ? 0 : 1;
    const timing = /^(\S+)\s*-->\s*(\S+)/.exec(lines[index]?.trim() ?? '');
    if (!timing) continue;
    const start = timestamp(timing[1]);
    const end = timestamp(timing[2]);
    const body = clean(lines.slice(index + 1).join('\n'));
    if (Number.isFinite(end) && end > start && body) cues.push({ start, end, body });
  }
  return cues;
}

function matching(name, files) {
  const stem = value => value.slice(0, value.lastIndexOf('.')).toLowerCase();
  const base = stem(name);
  return files.find(file => stem(file.name) === base)
    ?? files.find(file => stem(file.name).startsWith(base + '.'));
}

export function subtitles(nodi, video) {
  const button = document.querySelector('#captions');
  const dialog = document.querySelector('#subtitle-dialog');
  const select = document.querySelector('#tracks');
  const offset = document.querySelector('#offset');
  const timing = document.querySelector('#timing');
  const error = document.querySelector('#subtitle-error');
  const track = video.addTextTrack('subtitles', 'External');
  let controller, notice, selected;
  let entries = [];
  let source = [];
  let tenths = 0;

  function clear() {
    track.mode = 'hidden';
    while (track.cues.length) track.removeCue(track.cues[track.cues.length - 1]);
    track.mode = 'disabled';
  }

  function linePosition() {
    const hidden = video.parentElement.classList.contains('idle');
    return hidden ? -1 : -1 - Math.ceil(80 / Math.max(14, video.clientHeight * 0.06));
  }

  // Keep active lines above the overlay without resizing the picture.
  function place() {
    if (!track.cues?.length) return;
    const line = linePosition();
    const active = new Set(track.activeCues ? Array.from(track.activeCues) : []);
    let activeChanged = false;
    for (const cue of Array.from(track.cues)) {
      if (cue.line !== line) {
        cue.line = line;
        if (active.has(cue)) activeChanged = true;
      }
    }
    if (activeChanged && track.mode === 'showing') {
      track.mode = 'hidden';
      track.mode = 'showing';
    }
  }
  track.addEventListener('cuechange', place);
  new ResizeObserver(place).observe(video);

  function render() {
    clear();
    offset.textContent = `${tenths > 0 ? '+' : ''}${(tenths / 10).toFixed(1)} s`;
    if (!source.length) return;
    const line = linePosition();
    track.mode = 'hidden';
    for (const { start, end, body } of source) {
      const until = end + tenths / 10;
      if (until > 0) {
        const cue = new VTTCue(Math.max(0, start + tenths / 10), until, body);
        cue.line = line;
        track.addCue(cue);
      }
    }
    track.mode = 'showing';
  }

  async function choose(file) {
    controller?.abort();
    notice?.close();
    error.hidden = true;
    selected = file;
    select.value = file?.path ?? '';
    source = [];
    tenths = 0;
    timing.hidden = true;
    button.setAttribute('aria-pressed', 'false');
    render();
    if (!file) return;
    controller = new AbortController();
    const { signal } = controller;
    try {
      const bytes = await readBytes(nodi, file, signal);
      if (signal.aborted) return;
      source = parse(decode(bytes));
      if (!source.length) throw new Error('No cues');
      render();
      timing.hidden = false;
      button.setAttribute('aria-pressed', 'true');
    } catch (err) {
      if (signal.aborted) return;
      const text = failure(err, 'Couldn’t read these subtitles.', 'Subtitle file');
      error.querySelector('span').textContent = text;
      error.hidden = false;
      if (!dialog.open) {
        notice = nodi.notices.show({ kind: 'error', text,
          actions: [{ label: 'Try again', run: () => choose(file) }] });
      }
    }
  }

  function setFiles(name, files) {
    entries = files;
    select.replaceChildren(new Option('Off', ''), ...files.map(file => new Option(file.name, file.path)));
    button.disabled = !files.length;
    button.title = files.length ? 'Subtitles' : 'No subtitles in this folder';
    choose(matching(name, files));
  }

  button.addEventListener('click', () => dialog.showModal());
  document.querySelector('#close-subtitles').addEventListener('click', () => dialog.close());
  error.querySelector('ui-button').addEventListener('click', () => choose(selected));
  select.addEventListener('change', () => choose(entries.find(file => file.path === select.value)));
  timing.addEventListener('click', event => {
    const action = event.target.closest('ui-button');
    if (!action) return;
    const step = Number(action.dataset.step);
    tenths = step ? tenths + step : 0;
    render();
  });

  return { setFiles, place, dialog };
}
