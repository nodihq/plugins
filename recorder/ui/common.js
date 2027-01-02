import { connect, ErrorCode } from '/sdk/nodi.js';

export { ErrorCode };
export const connectionErrors = new Set([
  ErrorCode.SYSTEM_ACCESS_OFF, ErrorCode.UNAVAILABLE, ErrorCode.TIMEOUT, ErrorCode.NOT_FOUND
]);
export const nodi = await connect();
export const $ = id => document.getElementById(id);
export const element = (tag, text) => {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  return node;
};
export const time = seconds => {
  const s = Math.max(0, Math.floor(seconds));
  const parts = [Math.floor(s / 60) % 60, s % 60];
  if (s >= 3600) parts.unshift(Math.floor(s / 3600));
  return parts.map(n => String(n).padStart(2, '0')).join(':');
};
const capability = 'plugin.nodihq.recorder';
export function call(device, operation, input = {}, options = {}) {
  return nodi.devices.call({ device, capability, version: 1, operation, input, ...options });
}
export function open(device, operation, input = {}, options = {}) {
  return nodi.devices.open({ device, capability, version: 1, operation, input, ...options });
}
export function files(device, operation, input = {}) {
  return nodi.devices.call({ device, capability: 'system.files', version: 1, operation, input });
}
export function describe(error, device) {
  return ({
    [ErrorCode.DENIED]: 'Access was denied.',
    [ErrorCode.UNAVAILABLE]: 'The device is offline.',
    [ErrorCode.TIMEOUT]: 'The device did not respond.',
    [ErrorCode.LOGIN_REQUIRED]: error.message || 'Admin login required.',
    [ErrorCode.NOT_FOUND]: 'Recorder is unavailable on this system or the selected item is missing.',
    [ErrorCode.SYSTEM_ACCESS_OFF]: 'System access is off on ' + (device && !device.self ? device.name : 'this device') + '.',
    [ErrorCode.CANCELED]: 'Sign in to continue.',
    [ErrorCode.TOO_LARGE]: 'There is too much data for a single request.'
  })[error.code] || error.message || 'The operation failed.';
}
export function report(error, retry) {
  const handle = nodi.notices.show({
    kind: 'error', text: describe(error),
    actions: retry ? [{ label: 'Try again', run: () => { handle.close(); retry(); } }] : []
  });
}
export const join = (folder, name) => folder.startsWith('/')
  ? folder.replace(/\/$/, '') + '/' + name : folder.replace(/[\\/]$/, '') + '\\' + name;
// Where the user picks a device. Everything else shows the plain name.
export const deviceOption = d => d.name + (d.self ? ' (This device)' : '');
