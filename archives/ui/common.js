import { ErrorCode } from '/sdk/nodi.js';

export const ArchivesError = Object.freeze({
  MISSING: 'MISSING',
  UNSUPPORTED_SYSTEM: 'UNSUPPORTED_SYSTEM',
  LOGIN: 'LOGIN',
  CHANGED: 'CHANGED',
  UNSUPPORTED: 'UNSUPPORTED',
  DAMAGED: 'DAMAGED',
  LOCKED: 'LOCKED',
});

export const $ = id => document.getElementById(id);
export const windows = path => /^[a-z]:[\\/]/i.test(path);
export const base = path => path.split(windows(path) ? /[\\/]/ : '/').pop();
export const join = (dir, name) => dir + (/[\\/]$/.test(dir) ? '' : windows(dir) ? '\\' : '/') + name;
export function parent(path) {
  const sep = windows(path) ? '\\' : '/';
  const normal = windows(path) ? path.replaceAll('/', sep) : path;
  const root = windows(path) ? 3 : 1;
  return normal.slice(0, Math.max(root, normal.lastIndexOf(sep)));
}

export function absolute(path) {
  if (typeof path !== 'string' || !path || path.includes('\0')) return false;
  if (!windows(path) && !/^\/(?![\\/]|\?\?[\\/])/.test(path)) return false;
  return !path.split(/[\\/]/).some(part => part === '.' || part === '..');
}

export function label(el, value) {
  el.textContent = value;
  el.title = value;
}
export function part(tag, slot, text = '') {
  const el = document.createElement(tag);
  el.slot = slot;
  el.textContent = text;
  return el;
}
export function item(name, kind) {
  const row = document.createElement('ui-list-item');
  row.interactive = true;
  row.title = name;
  const icon = part('ui-icon', 'icon');
  icon.name = ({ dir: 'folder', file: 'file', link: 'link', hardlink: 'link' })[kind] || 'triangle-exclamation-point';
  row.append(icon, part('bdi', '', name));
  return row;
}
export function check(row, name, selected, update) {
  const box = part('ui-checkbox', 'end');
  box.setAttribute('aria-label', 'Select ' + name);
  row.selected = box.checked = selected.has(name);
  box.addEventListener('change', () => {
    if (box.checked) selected.add(name);
    else selected.delete(name);
    row.selected = box.checked;
    update();
  });
  row.append(box);
  return () => {
    box.checked = !box.checked;
    box.dispatchEvent(new Event('change'));
  };
}

export function size(n) {
  if (n < 0) return '—';
  const units = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'];
  let i = 0;
  while (n >= 1024 && i < units.length - 1) { n /= 1024; i++; }
  return Number(n.toFixed(n >= 10 ? 0 : 1)) + ' ' + units[i];
}
export const message = code => ({
  [ErrorCode.DENIED]: 'Permission denied.',
  [ErrorCode.UNAVAILABLE]: 'The device is offline or unreachable.',
  [ErrorCode.TIMEOUT]: 'The device took too long to respond.',
  [ErrorCode.LOGIN_REQUIRED]: 'Admin login required.',
  [ErrorCode.NOT_FOUND]: 'The file or folder no longer exists.',
  [ErrorCode.SYSTEM_ACCESS_OFF]: 'System access is off on this device.',
  [ArchivesError.MISSING]: 'No devices available.',
  [ArchivesError.UNSUPPORTED_SYSTEM]: 'Archives isn’t supported on this system.',
  [ArchivesError.LOGIN]: 'Admin login required.',
  [ErrorCode.BUSY]: 'The device is busy.',
  [ArchivesError.CHANGED]: 'The archive changed. Reload it before extracting.',
  [ErrorCode.INVALID_INPUT]: 'Check the file or folder name.',
  [ArchivesError.UNSUPPORTED]: 'This archive format isn’t supported.',
  [ArchivesError.DAMAGED]: 'The archive is incomplete or damaged.',
  [ErrorCode.CANCELED]: 'Canceled.',
  [ArchivesError.LOCKED]: 'This archive requires a password.',
})[code] || 'Couldn’t complete the operation. Check the file and permissions.';

const encoder = new TextEncoder();
export const send = (stream, data) => stream.write(encoder.encode(JSON.stringify(data) + '\n'));
export async function* receive(stream) {
  const decoder = new TextDecoder();
  let pending = '';
  while (true) {
    const chunk = await stream.read();
    if (chunk === null) return;
    pending += decoder.decode(chunk, { stream: true });
    const lines = pending.split('\n');
    pending = lines.pop();
    for (const line of lines) yield JSON.parse(line);
  }
}
export async function connectTo(nodi, device, operation, input, signal) {
  try {
    return await nodi.devices.open({ device, capability: 'plugin.nodihq.archives', version: 1, operation, input, signal });
  } catch (error) {
    if (error.code === ErrorCode.NOT_FOUND) throw { code: ArchivesError.UNSUPPORTED_SYSTEM };
    if (error.code === ErrorCode.DENIED || error.code === ErrorCode.CANCELED) throw { code: ArchivesError.LOGIN };
    throw error;
  }
}

export function unlock(name, wrong, proceed, cancel) {
  const dialog = $('unlock');
  $('secret').value = '';
  $('secret-field').error = wrong ? 'Incorrect password. Try again.' : '';
  label($('locked-file'), name);
  let accepted = false;
  $('key-form').onsubmit = event => {
    event.preventDefault();
    const pass = $('secret').value;
    if (!pass) return;
    accepted = true;
    dialog.close();
    proceed(pass);
  };
  dialog.addEventListener('close', () => {
    $('secret').value = '';
    $('key-form').onsubmit = null;
    if (!accepted) cancel();
  }, { once: true });
  dialog.showModal();
}
