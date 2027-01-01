import { ErrorCode } from '/sdk/nodi.js';

export const ReaderError = Object.freeze({
  LOCAL_BACKEND: 'LOCAL_BACKEND',
  DRM: 'DRM',
  LOCKED: 'LOCKED',
  CHANGED: 'CHANGED',
});

export const fileName = path => path.split(/[\\/]/).pop();
export const isPDF = path => /\.pdf$/i.test(path);
export const same = (a, b) => a?.device === b.device && a?.path === b.path;

export function validFile(file) {
  const { device, path } = file ?? {};
  return typeof device === 'string' && device.length > 0 && device.length <= 128 &&
    typeof path === 'string' && /^(?:\/(?![\\/]|\?\?[\\/])|[a-z]:[\\/](?![\\/]))/i.test(path) &&
    !path.includes('\0') && !path.split(/[\\/]/).some(s => s === '.' || s === '..') &&
    /^.+\.(pdf|epub)$/is.test(fileName(path));
}

export function message(error) {
  if (!navigator.onLine) return 'You’re offline.';
  return ({
    [ErrorCode.NOT_FOUND]: 'This file or folder no longer exists.',
    [ErrorCode.UNAVAILABLE]: 'The device holding the book is offline or unreachable.',
    [ReaderError.LOCAL_BACKEND]: 'Reader’s local backend is unavailable.',
    [ErrorCode.TIMEOUT]: 'The device took too long to respond.',
    [ErrorCode.SYSTEM_ACCESS_OFF]: 'System access is off on the device holding the book.',
    [ErrorCode.DENIED]: 'Sign in as admin to read files.',
    [ErrorCode.CANCELED]: 'Sign in as an admin to read files.',
    [ErrorCode.LOGIN_REQUIRED]: error?.message || 'Admin login required to read this file.',
    [ErrorCode.FAILED]: 'Couldn’t read the file or folder.',
    [ErrorCode.BUSY]: 'The device is busy.',
    [ReaderError.DRM]: 'Reader can’t open DRM-protected books.',
    [ReaderError.LOCKED]: 'This PDF is locked.',
    [ReaderError.CHANGED]: 'The file changed while it was open.',
  })[error?.code] ?? 'This document is damaged or unsupported.';
}

export function files(nodi, device, operation, input, signal, prompt = true) {
  return nodi.devices.call({ device, capability: 'system.files', version: 1, operation, input, signal, prompt });
}

export async function source(nodi, { device, path, local }, signal, prompt) {
  if (local) {
    return {
      size: local.size, signal,
      async read(offset, length) {
        signal.throwIfAborted();
        const bytes = await local.slice(offset, offset + length).arrayBuffer();
        signal.throwIfAborted();
        if (bytes.byteLength !== length) throw Error();
        return new Uint8Array(bytes);
      },
    };
  }
  const { info } = await files(nodi, device, 'stat', { path }, signal, prompt);
  if (info.kind !== 'file' || !Number.isSafeInteger(info.size) || info.size < 1) throw Error();
  const size = info.size;
  async function read(offset, length) {
    signal.throwIfAborted();
    if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(length) ||
        offset < 0 || length < 0 || offset + length > size) throw Error();
    const bytes = new Uint8Array(length);
    if (!length) return bytes;
    const stream = await nodi.devices.open({
      capability: 'plugin.nodihq.reader', version: 1, operation: 'range',
      input: { device, path, offset, length }, signal,
    }).catch(error => {
      if ([ErrorCode.NOT_FOUND, ErrorCode.UNAVAILABLE].includes(error.code)) throw { code: ReaderError.LOCAL_BACKEND };
      throw error;
    });
    const close = () => stream.close();
    signal.addEventListener('abort', close, { once: true });
    try {
      signal.throwIfAborted();
      // The status byte may share the first block with document bytes.
      const first = await stream.read();
      if (first?.[0] === 1) throw Object.assign(Error(), { code: ErrorCode.SYSTEM_ACCESS_OFF });
      if (first?.[0] !== 0) throw Object.assign(Error(), { code: ReaderError.CHANGED });
      let cursor = 0;
      for (let block = first.subarray(1); block; block = await stream.read()) {
        bytes.set(block, cursor);
        cursor += block.length;
      }
      if (cursor !== length) throw Object.assign(Error(), { code: ReaderError.CHANGED });
      return bytes;
    } finally {
      signal.removeEventListener('abort', close);
      close();
    }
  }
  return { size, read, signal };
}

const key = 'recent';
const fraction = n => Number.isFinite(n) && n >= 0 && n <= 1;
function parse(value) {
  if (!Array.isArray(value)) return [];
  return value.filter(item => validFile(item) && Number.isSafeInteger(item.index) && item.index >= 0 &&
    fraction(item.y) && fraction(item.x) && Number.isSafeInteger(item.offset) && item.offset >= 0)
    .slice(0, 200).map(({ device, path, index, y, x, offset }) => ({ device, path, index, y, x, offset }));
}

export function historyStore(nodi, changed) {
  let entries = [];
  const pending = [];
  let writing = false;
  const merge = (current, item) => [item, ...current.filter(old => !same(old, item))].slice(0, 200);
  async function flush() {
    if (writing) return;
    writing = true;
    try {
      while (pending.length) {
        const stored = parse(await nodi.data.get(key));
        const items = [...pending];
        const next = items.reduce(merge, stored);
        // Preserve the newest positions even when names are unusually long.
        const encoder = new TextEncoder();
        while (encoder.encode(JSON.stringify(next)).length > 256 * 1024) next.pop();
        await nodi.data.set(key, next);
        for (const item of items) {
          const saved = pending.indexOf(item);
          if (saved >= 0) pending.splice(saved, 1);
        }
      }
    } catch {
      nodi.notices.show({ kind: 'error', text: 'Couldn’t save your reading position.' });
    } finally {
      writing = false;
    }
  }
  nodi.data.subscribe(event => {
    if (event.key === key) {
      entries = pending.reduce(merge, parse(event.value));
      changed();
    }
  });
  return {
    get entries() { return entries; },
    async load() { entries = parse(await nodi.data.get(key)); },
    remember({ device, path }, { index, y = 0, x = 0, offset = 0 }) {
      const item = { device, path, index, y, x, offset };
      entries = merge(entries, item);
      const prior = pending.findIndex(old => same(old, item));
      if (prior >= 0) pending.splice(prior, 1);
      pending.push(item);
      changed();
      flush();
    },
  };
}
