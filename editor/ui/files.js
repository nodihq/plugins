import { connect, ErrorCode } from '/sdk/nodi.js';

export const nodi = await connect();
export const EditorError = Object.freeze({
  BINARY: 'BINARY',
  ENCODING: 'ENCODING',
  NOT_FILE: 'NOT_FILE',
  CHANGED: 'CHANGED',
});
export const $ = selector => document.querySelector(selector);
export const maxFile = 20 * 1024 * 1024;
export const encode = text => new TextEncoder().encode(text);

export function validPath(path) {
  if (typeof path !== 'string' || !path || path.includes('\0') || !path.isWellFormed()) return false;
  if (!/^(?:\/(?![\\/]|\?\?[\\/])|[a-z]:\\(?![\\/]))/i.test(path)) return false;
  if (path.split(/[\\/]/).some(part => part === '.' || part === '..')) return false;
  return encode(path).length <= 32768;
}

export const separator = path => path.startsWith('/') ? '/' : '\\';
export function normalize(path) {
  const sep = separator(path);
  const clean = sep === '/' ? path.replace(/\/+/g, '/') : path.replace(/[\\/]+/g, '\\');
  return clean.length > (sep === '/' ? 1 : 3) && clean.endsWith(sep) ? clean.slice(0, -1) : clean;
}
export const nameOf = path => path.split(separator(path)).at(-1) || path;
export const join = (path, name) => path + (path.endsWith(separator(path)) ? '' : separator(path)) + name;

export function parent(path) {
  const sep = separator(path);
  const root = sep === '/' ? 1 : 3;
  return path.slice(0, Math.max(root, path.lastIndexOf(sep)));
}

export function validName(name) {
  return typeof name === 'string' && name && !['.', '..'].includes(name) && !/[\\/\0]/.test(name);
}

export function files(device, operation, input = {}, signal) {
  return nodi.devices.call({ device, capability: 'system.files', version: 1, operation, input, signal });
}

const order = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
export async function list(device, path, signal) {
  const items = [];
  let after;
  for (;;) {
    const input = { path, limit: 500 };
    if (after !== undefined) input.after = after;
    const page = await files(device, 'list', input, signal);
    for (const { name, kind, to } of page.entries) {
      if (!validName(name)) continue;
      const folder = kind === 'dir' || to === 'dir';
      items.push({
        id: join(path, name), text: name, icon: folder ? 'folder' : 'file',
        expandable: folder,
      });
    }
    if (!page.more || !page.entries.length) break;
    // Keep the original cursor even for a non-UTF-8 name.
    after = page.entries.at(-1).name;
  }
  return items.sort((a, b) => Number(b.expandable) - Number(a.expandable) || order.compare(a.text, b.text));
}

function open(operation, input, signal) {
  return nodi.devices.open({ capability: 'plugin.' + nodi.app.id, version: 1, operation, input, signal });
}

function fail(code) {
  throw Object.assign(new Error(code), { code });
}

function decode(bytes) {
  if (bytes.includes(0)) fail(EditorError.BINARY);
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    fail(EditorError.ENCODING);
  }
}

export async function readDrop(file) {
  if (file.size > maxFile) fail(ErrorCode.TOO_LARGE);
  return decode(new Uint8Array(await file.arrayBuffer()));
}

export async function read({ device, path }) {
  const { info: { size, time, kind } } = await files(device, 'stat', { path });
  if (kind !== 'file') fail(EditorError.NOT_FILE);
  if (size > maxFile) fail(ErrorCode.TOO_LARGE);
  const connection = await open('read', { device, path });
  try {
    if (connection.output.error) fail(connection.output.error);
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (;;) {
      const chunk = await connection.read();
      if (!chunk) break;
      if (offset + chunk.length > size) fail(EditorError.CHANGED);
      bytes.set(chunk, offset);
      offset += chunk.length;
    }
    if (offset !== size) fail(EditorError.CHANGED);
    return { text: decode(bytes), version: { size, time } };
  } finally {
    connection.close();
  }
}

// Each backend response is a UTF-8 JSON line. Neither frames nor reads are
// aligned to record boundaries, and a multibyte character can span reads.
async function* messages(connection) {
  const decoder = new TextDecoder();
  let pending = '';
  for (;;) {
    const bytes = await connection.read();
    if (!bytes) break;
    const lines = (pending + decoder.decode(bytes, { stream: true })).split('\n');
    pending = lines.pop();
    for (const line of lines) {
      const message = JSON.parse(line);
      if (message.error) fail(message.error);
      yield message;
    }
  }
  if (pending) fail(ErrorCode.FAILED);
}

export function fileBytes(text) {
  if (text.includes('\0')) fail(EditorError.BINARY);
  if (!text.isWellFormed()) fail(EditorError.ENCODING);
  const bytes = encode(text);
  if (bytes.length > maxFile) fail(ErrorCode.TOO_LARGE);
  return bytes;
}

export async function write({ device, path }, text, expected) {
  const bytes = fileBytes(text);
  const connection = await open('write', { device, path, expected, length: bytes.length });
  try {
    let result;
    for await (const message of messages(connection)) {
      if (message.ready) {
        if (bytes.length) await connection.write(bytes);
        await connection.end();
      } else {
        result = message;
      }
    }
    if (!result || (!result.saved && !('conflict' in result))) fail(ErrorCode.FAILED);
    return result;
  } finally {
    connection.close();
  }
}

export async function search(input, signal, receive) {
  const connection = await open('search', input, signal);
  const stop = () => connection.close();
  signal.addEventListener('abort', stop, { once: true });
  try {
    if (signal.aborted) return;
    for await (const message of messages(connection)) {
      if (signal.aborted) break;
      receive(message);
    }
  } finally {
    signal.removeEventListener('abort', stop);
    connection.close();
  }
}

const errors = {
  [ErrorCode.NOT_FOUND]: 'The file or folder no longer exists.',
  [ErrorCode.LOGIN_REQUIRED]: 'Sign in as an administrator to continue.',
  [ErrorCode.CANCELED]: 'The request was canceled.',
  [ErrorCode.SYSTEM_ACCESS_OFF]: 'System access is off on the device holding the file.',
  [ErrorCode.DENIED]: 'You don’t have permission to access this location.',
  [ErrorCode.UNAVAILABLE]: 'The device is offline or disconnected.',
  [ErrorCode.TIMEOUT]: 'The device took too long to respond.',
  [ErrorCode.TOO_LARGE]: 'Editor supports files up to 20 MB.',
  [EditorError.BINARY]: 'Editor can only open text files.',
  [EditorError.ENCODING]: 'Editor supports only valid UTF-8 text.',
  [EditorError.NOT_FILE]: 'Only regular files can be opened.',
  [EditorError.CHANGED]: 'The file changed while it was being read.',
  [ErrorCode.BUSY]: 'The device is busy.',
};

export function explain(error, fallback = 'Check the path and your permissions.') {
  return errors[error.code] || fallback;
}

export function report(text, error, retry, fallback) {
  const permanent = [ErrorCode.TOO_LARGE, EditorError.BINARY, EditorError.ENCODING, EditorError.NOT_FILE].includes(error.code);
  const notice = nodi.notices.show({
    kind: 'error', text, detail: explain(error, fallback),
    actions: retry && !permanent ? [{
      label: 'Try again', run() { notice.close(); retry(); },
    }] : [],
  });
  return notice;
}

export function question(text, detail, choices, cancel = () => {}) {
  const actions = [...choices, { label: 'Cancel', run: cancel }];
  const notice = nodi.notices.show({
    kind: 'question', text, detail,
    actions: actions.map(({ run, ...button }) => ({
      ...button, run() { notice.close(); run(); },
    })),
  });
  return notice;
}
