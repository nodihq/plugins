import { connect, ErrorCode } from '/sdk/nodi.js';
export const nodi = await connect();
export const MusicError = Object.freeze({
  UNSUPPORTED: 'UNSUPPORTED',
  NETWORK: 'NETWORK',
  AUTOPLAY: 'AUTOPLAY',
});
export const $ = id => document.getElementById(id);
export function el(tag, text, attributes = {}) {
  const node = document.createElement(tag);
  if (text != null) node.textContent = text;
  for (const [key, value] of Object.entries(attributes)) node.setAttribute(key, value);
  return node;
}
export const icon = name => el('ui-icon', null, { name });
export function button(label, action, name) {
  const node = el('ui-button', name ? '' : label);
  if (name) {
    node.setAttribute('icon', '');
    node.setAttribute('aria-label', label);
    node.title = label;
    node.append(icon(name));
  }
  node.onclick = action;
  return node;
}
export function row(title, subtitle, tile, action) {
  const node = el('ui-list-item', title);
  node.title = subtitle ? title + '\n' + subtitle : title;
  if (subtitle) node.append(el('span', subtitle, { slot: 'subtitle' }));
  if (tile) {
    tile.slot = 'icon';
    node.append(tile);
  }
  if (action) {
    node.interactive = true;
    node.onclick = event => {
      if (!event.target.closest('[slot=end]')) action(event);
    };
  }
  return node;
}
export function menu(node, entries) {
  const more = el('ui-menu-button', null, { icon: '', slot: 'end', 'aria-label': 'More', title: 'More' });
  function choose(index) {
    if (node.isConnected && !node.closest('[inert]')) entries[index][1]();
  }
  more.append(icon('ellipsis'));
  for (const [i, [label, , danger]] of entries.entries()) {
    const item = el('ui-menu-item', label, { value: String(i) });
    if (danger) item.setAttribute('danger', '');
    item.onclick = () => choose(i);
    more.append(item);
  }
  node.append(more);
  node.oncontextmenu = async event => {
    event.preventDefault();
    const rect = node.getBoundingClientRect();
    const items = entries.map(([label, , danger], i) => ({ label, id: String(i), danger: !!danger }));
    try {
      const id = await nodi.menu.open({
        x: event.clientX || rect.x + 20, y: event.clientY || rect.y + 20, items,
      });
      if (id !== null) choose(Number(id));
    } catch (error) {
      if (error.code !== ErrorCode.CANCELED) problem(error);
    }
  };
}

export const system = (device, operation, input, signal, prompt = true) =>
  nodi.devices.call({ device, capability: 'system.files', version: 1, operation, input, signal, prompt });
export const stream = (operation, input, signal) =>
  nodi.devices.open({ capability: 'plugin.' + nodi.app.id, version: 1, operation, input, signal });

export function message(error) {
  const messages = {
    [ErrorCode.DENIED]: 'You don’t have permission to access this device.',
    [ErrorCode.SYSTEM_ACCESS_OFF]: 'System access is off on the device holding the file.',
    [ErrorCode.LOGIN_REQUIRED]: error?.message || 'Log in as an admin to continue.',
    [ErrorCode.CANCELED]: 'Admin login was canceled.',
    [ErrorCode.NOT_FOUND]: 'The file or folder is missing.',
    [ErrorCode.UNAVAILABLE]: 'The device is offline or unreachable.',
    [ErrorCode.TIMEOUT]: 'The connection timed out.',
    [ErrorCode.BUSY]: 'Music is busy.',
    [ErrorCode.TOO_LARGE]: 'There isn’t enough storage space.',
    [MusicError.UNSUPPORTED]: 'This browser can’t play this format.',
    [MusicError.NETWORK]: 'The connection was lost.',
    [MusicError.AUTOPLAY]: 'Press Play to start listening.',
    [ErrorCode.FAILED]: 'The file or folder couldn’t be opened.',
  };
  return Object.hasOwn(messages, error?.code) ? messages[error.code] : 'Couldn’t connect to Nodi.';
}

export function problem(error, retry, detail) {
  const handle = nodi.notices.show({
    kind: 'error', text: message(error), detail,
    actions: retry ? [{ label: 'Try again', run() { handle.close(); retry(); } }] : [],
  });
  return handle;
}
