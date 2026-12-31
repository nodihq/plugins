import { ErrorCode, nodi, open } from './common.js';

export function monitor() {
  const context = new AudioContext();
  context.resume().catch(() => {});
  let next = 0;
  const pending = new Set();
  return {
    close() { context.close().catch(() => {}); },
    push(pcm, { rate, channels }) {
      if (context.state === 'closed') return;
      const now = context.currentTime;
      if (next - now > .45) {
        for (const source of pending) source.stop();
        pending.clear();
        next = 0;
      }
      if (next <= now) next = now + .14;
      const frames = pcm.length / channels;
      const buffer = context.createBuffer(channels, frames, rate);
      for (let c = 0; c < channels; ++c) {
        const data = buffer.getChannelData(c);
        for (let i = 0; i < frames; ++i) data[i] = pcm[i * channels + c] / 32768;
      }
      const source = context.createBufferSource();
      source.buffer = buffer;
      source.connect(context.destination);
      source.onended = () => pending.delete(source);
      pending.add(source);
      source.start(next);
      next += buffer.duration;
    }
  };
}
export async function receive(connection, player, level) {
  const { rate, channels } = connection.output;
  if (![1, 2].includes(channels) || !Number.isInteger(rate) || rate < 8000 || rate > 384000) {
    throw new Error('The input format is unavailable.');
  }
  let tail = new Uint8Array();
  for (;;) {
    const chunk = await connection.read();
    if (!chunk) throw new Error('The audio source disconnected.');
    const buffer = new Uint8Array(tail.length + chunk.length);
    buffer.set(tail);
    buffer.set(chunk, tail.length);
    const length = buffer.length - buffer.length % (2 * channels);
    tail = buffer.slice(length);
    if (!length) continue;
    const pcm = new Int16Array(buffer.buffer, 0, length / 2);
    player.push(pcm, connection.output);
    level(peak(pcm));
  }
}
export function peak(pcm) {
  let value = 0;
  for (const sample of pcm) value = Math.max(value, Math.abs(sample));
  return value / 32768;
}
export class BrowserInput {
  id = 'browser-' + Array.from(crypto.getRandomValues(new Uint8Array(16)), x => x.toString(16).padStart(2, '0')).join('');
  constructor(device, onAudio, onEnd, onShare) {
    this.device = device;
    this.onAudio = onAudio;
    this.onEnd = onEnd;
    this.onShare = onShare;
    this.ready = this.start();
  }
  close() {
    this.closed = true;
    this.mic?.close();
    this.unshare();
  }
  async start() {
    try {
      this.mic = await nodi.microphone.open();
    } catch (error) {
      throw new Error(({
        [ErrorCode.DENIED]: 'Allow this browser to use the microphone.',
        [ErrorCode.NOT_FOUND]: 'No microphone was found in this browser.',
        [ErrorCode.UNAVAILABLE]: 'The microphone requires a supported browser on HTTPS or localhost.'
      })[error.code] || 'This browser cannot open the microphone.');
    }
    if (this.closed) { this.mic.close(); return; }
    this.pump().catch(error => this.end(error));
  }
  // Local monitoring only waits for ready. The offer carries no samples.
  share() {
    return this.sharing ??= this.advertise().catch(error => {
      this.sharing = null;
      throw error;
    });
  }
  async advertise() {
    await this.ready;
    if (this.closed) return;
    const { rate, channels } = this.mic;
    const offer = await open(this.device, 'offer', { input: this.id, rate, channels });
    if (this.closed) { offer.close(); return; }
    this.offer = offer;
    this.onShare();
    this.followDemand(offer).catch(error => {
      if (this.offer === offer) this.unshare(error);
    });
  }
  async followDemand(offer) {
    while (this.offer === offer) {
      const data = await offer.read();
      if (this.offer !== offer) return;
      if (!data) throw new Error('The microphone connection ended.');
      if (!data.at(-1)) {
        this.closePipe();
      } else if (!this.pipe) {
        const pipe = await open(this.device, 'browser', { input: this.id });
        if (this.offer !== offer) { pipe.close(); return; }
        this.pipe = pipe;
        pipe.read().then(() => {
          if (this.pipe === pipe) this.unshare(new Error('The microphone connection ended.'));
        }, error => {
          if (this.pipe === pipe) this.unshare(error);
        });
      }
    }
  }
  closePipe() {
    const pipe = this.pipe;
    this.pipe = null;
    this.writing = false;
    this.queue.length = this.queued = 0;
    pipe?.close();
  }
  unshare(error) {
    const offer = this.offer;
    this.offer = this.sharing = null;
    this.closePipe();
    offer?.close();
    if (!this.closed) this.onShare(error);
  }
  end(error) {
    if (this.closed) return;
    this.close();
    this.onEnd(error || new Error('The browser microphone closed.'));
  }
  queue = [];
  queued = 0;
  async send(pipe) {
    this.writing = true;
    while (this.queue.length && this.pipe === pipe) {
      const chunk = this.queue.shift();
      this.queued -= chunk.length;
      await pipe.write(new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength));
    }
    if (this.pipe === pipe) this.writing = false;
  }
  async pump() {
    while (!this.closed) {
      const chunk = await this.mic.read();
      if (!chunk) return this.end();
      this.onAudio(chunk, this.mic);
      const pipe = this.pipe;
      if (!pipe) continue;
      this.queue.push(chunk);
      this.queued += chunk.length;
      const limit = this.mic.rate * this.mic.channels / 2;
      while (this.queued > limit && this.queue.length > 1) this.queued -= this.queue.shift().length;
      if (!this.writing) this.send(pipe).catch(error => {
        if (this.pipe === pipe) this.unshare(error);
      });
    }
  }
}
