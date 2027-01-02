import {connect, ErrorCode} from '/sdk/nodi.js';

export {ErrorCode};
export const nodi = await connect();
export const $ = id => document.getElementById(id);
export function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [name, v] of Object.entries(attrs)) {
    if (v !== false && v != null) node.setAttribute(name, v === true ? '' : v);
  }
  node.append(...children);
  return node;
}
export const box = (name, ...children) => el('div', {class: name}, ...children);
export const field = (label, node) => el('ui-field', {label}, node);
export function button(text, click, attrs) {
  const b = el('ui-button', attrs, text);
  b.addEventListener('click', click);
  return b;
}
export function icon(name, label, run) {
  return button(el('ui-icon', {name}), run, {icon: true, title: label, 'aria-label': label});
}
export function input(label, value, update, type = 'text') {
  const node = el(type === 'area' ? 'ui-textarea' : 'ui-input',
    {type: type === 'area' ? null : type, 'aria-label': label, placeholder: label, spellcheck: 'false'});
  node.value = value;
  node.addEventListener('input', () => update(node.value));
  return node;
}
export function options(node, entries, value) {
  node.replaceChildren(...entries.map(([id, text]) => el('option', {value: id, selected: value === id}, text)));
  node.value = value;
  return node;
}
export function select(label, entries, value, change) {
  const node = options(el('ui-select', {'aria-label': label}), entries, value);
  node.addEventListener('change', () => change(node.value));
  return node;
}
export function check(label, checked, change, compact = false) {
  const node = el('ui-checkbox', {checked, 'aria-label': label}, compact ? '' : label);
  node.addEventListener('change', () => change(node.checked));
  return node;
}
export function target(device, operation, input, extra) {
  return {device, capability: 'plugin.nodihq.requests', version: 1, operation, input, ...extra};
}
export const call = (...args) => nodi.devices.call(target(...args));
export function describe(e) {
  return ({
    [ErrorCode.DENIED]: 'Admin login required.',
    [ErrorCode.LOGIN_REQUIRED]: e.message || 'Admin login required.',
    [ErrorCode.UNAVAILABLE]: 'Device offline or disconnected.',
    [ErrorCode.SYSTEM_ACCESS_OFF]: e.destination ? 'System access is off on the destination device.' :
      'Turn on system access on the device.',
    [ErrorCode.CANCELED]: 'Operation canceled.',
    [ErrorCode.TIMEOUT]: 'The device took too long to respond.',
    [ErrorCode.NOT_FOUND]: 'Requests is unavailable on this system or the selected item is missing.',
    [ErrorCode.TOO_LARGE]: 'The data exceeds the storage or message limit.',
    [ErrorCode.BUSY]: 'The device is busy.',
    [ErrorCode.INVALID_INPUT]: 'Check the file path and name.',
  })[e.code] || (e.code ? 'The device could not complete the operation.' : e.message);
}
export function notice(text, kind = 'done', retry, label = 'Try again') {
  const n = nodi.notices.show({kind, text, actions: retry ? [
    {label, run: () => { n.close(); retry(); }},
  ] : []});
  return n;
}

export function copy(text) {
  const previous = document.activeElement;
  const area = el('ui-textarea', {readonly: true, class: 'clipboard', 'aria-label': 'Copy text'});
  area.value = text;
  document.body.append(area);
  try {
    nodi.window.focus(area);
    area.select();
    if (document.execCommand('copy')) notice('Copied.');
    else notice('Could not copy. Select the text and use the copy shortcut.', 'error');
  } finally {
    area.remove();
    if (previous) nodi.window.focus(previous);
  }
}

const dialog = $('dialog');
$('dismiss').onclick = () => dialog.close();
dialog.addEventListener('close', () => {
  $('dialog-body').replaceChildren();
  $('confirm').onclick = null;
});
export function dialogError(text) {
  $('dialog-error').textContent = text;
  $('dialog-error').hidden = !text;
}
export function modal(heading, children, label, action) {
  dialog.setAttribute('heading', heading);
  $('dialog-body').replaceChildren(...children);
  dialogError('');
  const submit = $('confirm');
  submit.textContent = label;
  submit.disabled = false;
  submit.onclick = async () => {
    dialogError('');
    submit.disabled = true;
    try {
      if (await action() !== false) dialog.close();
    } catch (error) {
      dialogError(describe(error));
    } finally { submit.disabled = false; }
  };
  dialog.showModal();
}

function join(folder, name) {
  // Linux and macOS allow a backslash in a folder name.
  const complete = folder.startsWith('/') ? folder.endsWith('/') : /[\\/]$/.test(folder);
  return folder + (complete ? '' : /^[a-z]:/i.test(folder) ? '\\' : '/') + name;
}

// Paths always belong to the device in the picker, including Windows drives.
export function fileDialog(devices, device, apply, saving = false) {
  const roots = el('ui-select', {'aria-label': 'Location'});
  const list = box('chooser');
  const path = input(saving ? 'Folder' : 'File path', '', () => {});
  const name = input('File name', 'response', () => {});
  const replace = check('Replace existing file', false, () => {});
  let folder = '', revision = 0;
  const remote = (operation, input) => nodi.devices.call({device, capability: 'system.files', version: 1, operation, input});
  const choose = select('Device', devices.map(d => [d.id, d.name + (d.self ? ' (This device)' : d.online ? '' : ' (Offline)')]), device, id => {
    device = id;
    path.value = '';
    start();
  });
  choose.disabled = !saving;
  async function start() {
    const token = ++revision;
    list.replaceChildren();
    try {
      const {home, roots: drives} = await remote('roots', {});
      if (revision !== token || !dialog.open) return;
      const locations = [home, ...drives].filter(p => typeof p === 'string');
      options(roots, locations.map(p => [p, p]), locations[0]);
      load(locations[0] || '');
    } catch (error) { if (token === revision) dialogError(describe(error)); }
  }
  async function load(dir, after) {
    const token = ++revision;
    dialogError('');
    if (after == null) list.replaceChildren();
    try {
      const page = await remote('list', after == null ? {path: dir} : {path: dir, after});
      if (token !== revision || !dialog.open) return;
      if (typeof page.path !== 'string') throw Error('Enter a folder with a UTF-8 path.');
      folder = page.path;
      path.value = folder;
      for (const entry of page.entries) {
        const isDir = entry.kind === 'dir' || entry.to === 'dir';
        if (typeof entry.name !== 'string' || (!isDir && (saving || ![entry.kind, entry.to].includes('file')))) continue;
        const item = el('ui-list-item', {interactive: true}, el('ui-icon', {name: isDir ? 'folder' : 'file'}), ' ', entry.name);
        const full = join(folder, entry.name);
        item.onclick = () => {
          if (isDir) load(full);
          else path.value = full;
        };
        list.append(item);
      }
      if (page.more) {
        const more = button('Load more', () => { more.remove(); load(folder, page.entries.at(-1).name); });
        list.append(more);
      }
      if (!list.childElementCount) list.append(el('small', {}, 'No items'));
    } catch (error) { if (token === revision) dialogError(describe(error)); }
  }
  roots.addEventListener('change', () => load(roots.value));
  const toolbar = box('line', roots, icon('arrow-up', 'Parent folder', () => load(join(folder, '..'))),
    icon('refresh-cw', 'Open folder', () => load(path.value)));
  modal(saving ? 'Save as file' : 'Choose file', [
    field('Device', choose), toolbar, list, path, ...(saving ? [name, replace] : []),
  ], saving ? 'Save' : 'Choose', () => {
    if (!path.value) throw Error('Enter a path.');
    if (saving && (!name.value || /[\\/]/.test(name.value) || ['.', '..'].includes(name.value))) throw Error('Enter a file name.');
    return apply(device, saving ? join(path.value, name.value) : path.value, replace.checked);
  });
  dialog.addEventListener('close', () => revision++, {once: true});
  start();
}
