import { ErrorCode } from '/sdk/nodi.js';

const extensions = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'avif', 'bmp', 'ico']);

export function isImage(name) {
  const dot = name.lastIndexOf('.');
  return dot > 0 && extensions.has(name.slice(dot + 1).toLowerCase());
}

export function displayName(text) {
  return text.replace(/[\x00-\x1f\x7f-\x9f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g,
    char => `\\u${char.charCodeAt(0).toString(16).toUpperCase().padStart(4, '0')}`);
}

function separator(path) {
  return path.startsWith('/') ? '/' : '\\';
}

export function parent(path) {
  const root = path.startsWith('/') ? 1 : 3;
  if (path.length <= root) return null;
  return path.slice(0, Math.max(root, path.lastIndexOf(separator(path))));
}

function validPath(path) {
  return typeof path === 'string' && /^(?:\/|[A-Za-z]:\\)/.test(path)
    && !/^[\\/]{2}|\0/.test(path)
    && !path.split(/[\\/]/).some(part => part === '.' || part === '..' || part === '??');
}

// Match Files, including long numbers, leading zeroes and the final case-sensitive tie.
export function byName(a, b) {
  const left = a.name.toLowerCase();
  const right = b.name.toLowerCase();
  let i = 0;
  while (i < left.length && i < right.length) {
    if (/\d/.test(left[i]) && /\d/.test(right[i])) {
      const x = left.slice(i).match(/^\d+/)[0];
      const y = right.slice(i).match(/^\d+/)[0];
      const diff = BigInt(x) - BigInt(y);
      if (diff) return diff < 0n ? -1 : 1;
      if (x.length !== y.length) return x.length - y.length;
      i += x.length;
    } else {
      if (left[i] !== right[i]) return left.charCodeAt(i) - right.charCodeAt(i);
      i++;
    }
  }
  return left.length - right.length || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
}

export function imageURL(nodi, file, signal) {
  if (!file.local) return nodi.files.url({ device: file.device, path: file.path });
  const url = URL.createObjectURL(file.local);
  signal.addEventListener('abort', () => URL.revokeObjectURL(url), { once: true });
  return url;
}

export function selection(params, devices) {
  if (!Array.isArray(params?.open)) return [];
  const files = [];
  for (const item of params.open) {
    if (!item || typeof item.device !== 'string' || !devices.some(d => d.id === item.device)
        || !validPath(item.path)) return [];
    const { device, path } = item;
    const name = path.slice(path.lastIndexOf(separator(path)) + 1);
    if (!isImage(name)) return [];
    files.push({ device, path, name: displayName(name) });
  }
  return files.sort(byName);
}

export function call(nodi, device, operation, input, signal) {
  return nodi.devices.call({ device, capability: 'system.files', version: 1, operation, input, signal });
}

export async function listFolder(nodi, device, path, signal) {
  const folders = [];
  const images = [];
  const sep = separator(path);
  const prefix = path.endsWith(sep) ? path : path + sep;
  const input = { path, limit: 500 };
  while (true) {
    const { entries, more } = await call(nodi, device, 'list', input, signal);
    signal.throwIfAborted();
    for (const entry of entries ?? []) {
      const { name, kind, to, size } = entry;
      if (typeof name !== 'string' || !name || name.includes(sep) || !validPath(prefix + name)) continue;
      const file = { device, path: prefix + name, name: displayName(name) };
      const target = kind === 'link' ? to : kind;
      if (target === 'dir') folders.push(file);
      if (target === 'file' && isImage(name)) {
        if (kind === 'file') file.size = size;
        images.push(file);
      }
    }
    if (!more) break;
    // Keep the raw cursor, even for a name that cannot be opened as a URL.
    input.after = entries.at(-1).name;
  }
  return { folders: folders.sort(byName), images: images.sort(byName) };
}

export async function readSize(nodi, file, signal) {
  const { info } = await call(nodi, file.device, 'stat', { path: file.path }, signal);
  if (info.kind !== 'file') throw new Error('Expected a file');
  file.size = info.size;
}

export function bytes(size) {
  if (!Number.isFinite(size)) return '';
  const units = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'];
  let index = 0;
  while (size >= 999.5 && index < units.length - 1) {
    size /= 1000;
    index++;
  }
  return `${size.toFixed(index && size < 10 ? 1 : 0)} ${units[index]}`;
}

export function describe(error, device, target) {
  if (device?.online === false) return 'This device is offline.';
  switch (error.code) {
    case ErrorCode.UNAVAILABLE:
    case ErrorCode.TIMEOUT: return 'Connection lost. Check your network.';
    case ErrorCode.DENIED: return 'Access denied.';
    case ErrorCode.SYSTEM_ACCESS_OFF: return 'System access is off on this device.';
    case ErrorCode.CANCELED:
    case ErrorCode.LOGIN_REQUIRED: return 'Log in as an admin to view images.';
    case ErrorCode.NOT_FOUND: return `${target} not found.`;
    case ErrorCode.TOO_LARGE: return 'Open a new window to view more images.';
    default: return `Couldn’t open this ${target.toLowerCase()}.`;
  }
}
