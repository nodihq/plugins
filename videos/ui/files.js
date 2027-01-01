import { ErrorCode } from '/sdk/nodi.js';

export const VideosError = Object.freeze({
  LOCAL_BACKEND: 'LOCAL_BACKEND',
});

export const video = /^.+\.(mp4|m4v|webm|ogv|mov|mkv)$/is;
const subtitle = /^.+\.(srt|vtt)$/is;
const order = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });

export function validPath(path) {
  return typeof path === 'string' && /^(\/(?!\?\?[\\/])|[a-z]:\\)/i.test(path) &&
    !/^[\\/]{2}/.test(path) && !path.includes('\0') &&
    !path.split(/[\\/]/).some(part => part === '.' || part === '..');
}

function separator(path) {
  return path.startsWith('/') ? '/' : '\\';
}

export function parent(path) {
  const root = path.startsWith('/') ? 1 : 3;
  if (path.length <= root) return null;
  return path.slice(0, Math.max(root, path.lastIndexOf(separator(path))));
}

export function openFile(params, devices) {
  if (!Array.isArray(params?.open)) return null;
  for (const item of params.open) {
    if (!validPath(item?.path) || !devices.some(d => d.id === item.device)) continue;
    const { device, path } = item;
    const name = path.slice(path.lastIndexOf(separator(path)) + 1);
    if (video.test(name)) return { device, path, name };
  }
  return null;
}

export function files(nodi, device, operation, input, signal, prompt = true) {
  return nodi.devices.call({ device, capability: 'system.files', version: 1, operation, input, signal, prompt });
}

export async function readFolder(nodi, device, path, signal, prompt = true) {
  const folders = [], videos = [], subtitles = [];
  let after;
  do {
    const page = await files(nodi, device, 'list', after ? { path, after } : { path }, signal, prompt);
    const slash = separator(path);
    const base = path.endsWith(slash) ? path : path + slash;
    for (const entry of page.entries) {
      const { name, size } = entry;
      if (typeof name !== 'string' || !name || name.includes(slash)) continue;
      const file = { device, name, path: base + name, size };
      if (!validPath(file.path)) continue;
      const kind = entry.kind === 'link' ? entry.to : entry.kind;
      if (kind === 'dir') folders.push(file);
      if (kind === 'file' && video.test(name)) videos.push(file);
      if (kind === 'file' && subtitle.test(name)) subtitles.push(file);
    }
    after = page.more && page.entries.at(-1)?.name;
  } while (after);
  for (const items of [folders, videos, subtitles]) items.sort((a, b) => order.compare(a.name, b.name));
  return { folders, videos, subtitles };
}

export function failure(error, fallback, what = 'File') {
  if (!navigator.onLine) return 'No network connection.';
  switch (error.code) {
    case ErrorCode.NOT_FOUND: return `${what} not found.`;
    case VideosError.LOCAL_BACKEND: return 'The local subtitle reader is unavailable.';
    case ErrorCode.UNAVAILABLE: return 'The device holding the file is offline or unreachable.';
    case ErrorCode.TIMEOUT: return 'The connection timed out.';
    case ErrorCode.DENIED: return 'You don’t have permission to open this file or folder.';
    case ErrorCode.SYSTEM_ACCESS_OFF: return 'System access is off on the device holding the file.';
    case ErrorCode.LOGIN_REQUIRED: return error.message || 'Admin login required to read this file.';
    case ErrorCode.CANCELED: return 'Log in as an admin to continue.';
    default: return fallback;
  }
}

export function time(seconds) {
  const total = Math.floor(seconds);
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor(total / 60) % 60;
  const pad = n => String(n).padStart(2, '0');
  return `${hours ? hours + ':' + pad(minutes) : minutes}:${pad(total % 60)}`;
}

export function size(bytes) {
  const units = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'];
  let index = 0;
  while (bytes >= 1024 && index < units.length - 1) {
    bytes /= 1024;
    index++;
  }
  return `${Number(bytes.toFixed(1))} ${units[index]}`;
}
