import { connect, ErrorCode } from '/sdk/nodi.js';

export const nodi = await connect();
export const $ = id => document.getElementById(id);
export const devices = new Map();
export const deviceName = id => devices.get(id)?.name || 'Unknown device';
export const online = device => device.self || device.online;
export const date = ms => new Date(ms).toLocaleString(undefined, {
  year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', second: '2-digit',
});

export function bytes(n) {
  const units = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'];
  let index = 0;
  while (n >= 1024 && index < units.length - 1) {
    n /= 1024;
    index++;
  }
  return n.toLocaleString(undefined, { maximumFractionDigits: 1 }) + ' ' + units[index];
}

export function el(tag, text, attrs = {}) {
  const node = document.createElement(tag);
  if (text != null) node.textContent = text;
  for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, value);
  return node;
}

export function describe(error) {
  const codes = {
    [ErrorCode.DENIED]: 'Access denied. Check the plugin permissions.',
    [ErrorCode.CANCELED]: 'The request was canceled.',
    [ErrorCode.UNAVAILABLE]: 'The device is offline or unreachable.',
    [ErrorCode.SYSTEM_ACCESS_OFF]: 'Turn on system access on this device.',
    [ErrorCode.LOGIN_REQUIRED]: error.message || 'Admin login required.',
    [ErrorCode.NOT_FOUND]: 'The file or folder is missing.',
    [ErrorCode.INVALID_INPUT]: 'Check the folder path.',
    [ErrorCode.BUSY]: 'The device is busy.',
    [ErrorCode.TIMEOUT]: 'The device did not respond.',
    [ErrorCode.TOO_LARGE]: 'There is too much data for one request.',
    [ErrorCode.FAILED]: 'The operation failed. Check permissions and available space.',
  };
  return error.userMessage || codes[error.code] || 'Could not complete the request.';
}

export function errorBar(id, error, retry) {
  const bar = $(id);
  bar.hidden = !error;
  bar.replaceChildren();
  if (!error) return;
  bar.append(typeof error === 'string' ? error : describe(error));
  if (retry) {
    const button = el('ui-button', 'Try again', { slot: 'actions', size: 'small' });
    button.onclick = retry;
    bar.append(button);
  }
}

export function notice(error, retry) {
  const handle = nodi.notices.show({
    kind: 'error', text: describe(error),
    actions: retry ? [{ label: 'Try again', run() { handle.close(); retry(); } }] : [],
  });
}

export async function call(device, operation, input = {}) {
  const out = await nodi.devices.call({
    device, capability: 'plugin.nodihq.backup', version: 1, operation, input,
    prompt: !['list', 'details'].includes(operation), timeout: operation === 'list' ? 8000 : 30000,
  });
  if (out.error) throw { userMessage: out.error };
  return out;
}

export function address(task) {
  return { id: task.id, revision: task.revision };
}

export function showPlace(id, place) {
  const row = $(id);
  if (!place) {
    row.replaceChildren(el('small', 'No folder selected'));
    return;
  }
  row.replaceChildren(el('span', deviceName(place.device)), el('code', place.path));
}

export function join(path, name) {
  const sep = path.startsWith('/') ? '/' : '\\';
  return path + (path.endsWith(sep) ? '' : sep) + name.replaceAll('/', sep);
}

export function files(device, operation, input) {
  return nodi.devices.call({ device, capability: 'system.files', version: 1, operation, input });
}

export function reserved(name) {
  return /^(\.nodi-versions$|\.nodi-backup-[a-z0-9]{26,}\.(tmp|old)$|\.nodi-part-)/i.test(name);
}

export function usable(name, dir) {
  return typeof name === 'string' && name && name !== '.' && name !== '..' &&
    !name.includes('/') && !name.includes('\0') && (dir.startsWith('/') || !name.includes('\\')) && !reserved(name);
}

export async function pages(device, path, current, visit) {
  let after;
  while (current()) {
    const out = await files(device, 'list', after ? { path, after } : { path });
    if (!current()) return;
    visit(out.entries);
    if (!out.more) break;
    after = out.entries.at(-1).name;
  }
}
