import { connect, ErrorCode } from '/sdk/nodi.js';

export const nodi = await connect();
export const $ = selector => document.querySelector(selector);
const capability = 'plugin.nodihq.photos';

export function call(device, operation, input, signal, prompt = true) {
  return nodi.devices.call({ device, capability, version: 1, operation, input, signal, prompt });
}

export function files(device, operation, input, signal) {
  return nodi.devices.call({ device, capability: 'system.files', version: 1, operation, input, signal });
}

export async function pages(device, operation, input, key, signal, prompt = false) {
  const result = [];
  for (;;) {
    const page = await call(device, operation, { ...input, offset: result.length }, signal, prompt);
    result.push(...page[key]);
    if (!page.more) return result;
  }
}

export async function stream(device, operation, input, signal, read) {
  const connection = await nodi.devices.open({ device, capability, version: 1, operation, input, signal });
  const close = () => connection.close();
  signal.addEventListener('abort', close);
  try {
    signal.throwIfAborted();
    return await read(connection);
  } finally {
    signal.removeEventListener('abort', close);
    close();
  }
}

export async function thumbnails(device, ids, signal, receive) {
  return stream(device, 'thumbnails', { ids }, signal, async connection => {
    let chunk = new Uint8Array();
    async function take(n) {
      const bytes = new Uint8Array(n);
      for (let offset = 0; offset < n;) {
        if (!chunk.length) chunk = await connection.read();
        if (!chunk) throw new Error('Incomplete thumbnail');
        const part = chunk.subarray(0, n - offset);
        bytes.set(part, offset);
        chunk = chunk.subarray(part.length);
        offset += part.length;
      }
      return bytes;
    }
    for (const id of ids) {
      const length = new DataView((await take(4)).buffer).getUint32(0);
      if (length > 1 << 20) throw new Error('Invalid thumbnail size');
      const data = await take(length);
      signal.throwIfAborted();
      receive(id, data);
    }
  });
}

export function explain(error, fallback = 'Couldn’t load photos.') {
  switch (error.code) {
    case ErrorCode.LOGIN_REQUIRED: return error.message || 'Admin login required.';
    case ErrorCode.DENIED:
    case ErrorCode.CANCELED: return 'Log in as an admin to continue.';
    case ErrorCode.SYSTEM_ACCESS_OFF: return 'System access is off.';
    case ErrorCode.TIMEOUT:
    case ErrorCode.UNAVAILABLE: return 'Can’t reach this device.';
    case ErrorCode.NOT_FOUND: return 'File or folder not found.';
    case ErrorCode.INVALID_INPUT: return 'Choose a folder that isn’t hidden or a link.';
    case ErrorCode.TOO_LARGE: return 'This window has reached its limit. Reopen Photos.';
    default: return fallback;
  }
}

export function notice(text, retry, onClose, label = 'Try again') {
  return nodi.notices.show({
    kind: 'error', text, onClose,
    actions: retry ? [{ label, run: retry }] : [],
  });
}

// Display a camera clock reading as written, even in a different time zone.
export function timestamp(iso) {
  return iso.slice(0, 19).replace('T', ' ') + (iso.length > 19 ? ' ' + iso.slice(19) : '');
}

export function icon(name, size = 16) {
  const node = document.createElement('ui-icon');
  node.setAttribute('name', name);
  node.setAttribute('size', size);
  return node;
}
