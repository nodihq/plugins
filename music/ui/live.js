import { ErrorCode } from '/sdk/nodi.js';
import { $, MusicError, nodi } from './common.js';

export function sourcePort(change) {
  let sender;
  nodi.ports.input('source', {
    element: $('now'),
    onValue({ type, value, from }) {
      if (type !== 'nodihq.recorder/source' || value?.type !== 'live') return;
      const { device, input, label } = value;
      if (typeof device !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(device) ||
          typeof label !== 'string' || !label.trim() || [...label].length > 200 ||
          (input !== undefined && (typeof input !== 'string' || !input || [...input].length > 256))) return;
      const same = sender?.window === from.window && sender?.port === from.port;
      sender = from;
      change({ device, input, label }, same);
    },
    onDisconnect({ from }) {
      if (sender?.window !== from.window || sender?.port !== from.port) return;
      sender = null;
      change(null);
    },
  });
}

export function liveSource({ device, input }) {
  return { type: 'live', device, ...(input && { input }) };
}

// Both AudioContext and capture must start in the user's press handler.
export function capture({ device, input }, volume, ended) {
  const context = new AudioContext();
  const gain = context.createGain();
  gain.gain.value = volume;
  gain.connect(context.destination);
  const abort = new AbortController();
  const scheduled = new Set();
  let connection, next = 0, tail = new Uint8Array();

  function stop() {
    if (abort.signal.aborted) return;
    abort.abort();
    connection?.close();
    context.close();
  }

  function schedule(chunk, rate, channels) {
    const bytes = new Uint8Array(tail.length + chunk.length);
    bytes.set(tail);
    bytes.set(chunk, tail.length);
    const stride = channels * 2;
    const frames = Math.floor(bytes.length / stride);
    tail = bytes.slice(frames * stride);
    if (!frames) return;

    // Rebase on an underrun. Drop old whole frames if delivery catches up in a burst.
    const now = context.currentTime;
    if (next + frames / rate > now + 0.5) {
      for (const node of scheduled) node.stop();
      scheduled.clear();
      next = 0;
    }
    if (!next || next <= now) next = now + 0.15;
    const count = Math.min(frames, Math.floor(rate * 0.35));
    const pcm = new DataView(bytes.buffer, (frames - count) * stride);
    const buffer = context.createBuffer(channels, count, rate);
    for (let c = 0; c < channels; c++) {
      const samples = buffer.getChannelData(c);
      for (let i = 0; i < count; i++) samples[i] = pcm.getInt16(i * stride + c * 2, true) / 32768;
    }
    const node = context.createBufferSource();
    node.buffer = buffer;
    node.connect(gain);
    node.onended = () => scheduled.delete(node);
    scheduled.add(node);
    node.start(next);
    next += buffer.duration;
  }

  async function read() {
    const { rate, channels } = connection.output;
    if (!Number.isInteger(rate) || rate <= 0 || ![1, 2].includes(channels)) throw { code: ErrorCode.INVALID_INPUT };
    for (let chunk; (chunk = await connection.read()); ) {
      if (abort.signal.aborted) return;
      schedule(chunk, rate, channels);
    }
    throw { code: MusicError.NETWORK };
  }
  const ready = Promise.all([
    context.resume(),
    nodi.devices.open({
      device, capability: 'plugin.nodihq.recorder', version: 1, operation: 'capture',
      input: input ? { input } : {}, signal: abort.signal,
    }).then(stream => {
      connection = stream;
      if (abort.signal.aborted) stream.close();
    }),
  ]).then(() => {
    if (!abort.signal.aborted) read().catch(error => {
      if (abort.signal.aborted) return;
      stop();
      ended(error);
    });
  }).catch(error => { stop(); throw error; });
  return { ready, stop, setVolume(value) { gain.gain.value = value; } };
}
