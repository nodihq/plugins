import { ErrorCode } from '/sdk/nodi.js';
import { $, absolute, ArchivesError, base, check, item, join, message, parent, part, size } from './common.js';

const titles = { open: 'Open archive', add: 'Add files and folders', folder: 'Choose a folder' };
const actions = { open: 'Open', add: 'Add', folder: 'Choose' };

// Each navigation invalidates outstanding responses, including device changes.
export function makePicker(nodi, devices) {
  const dialog = $('picker');
  const device = $('device');
  const roots = $('roots');
  const address = $('address');
  let request = 0;
  let state;
  const call = (operation, input) => nodi.devices.call({
    device: device.value, capability: 'system.files', version: 1, operation, input,
  });

  function status() {
    const { mode, picked, path } = state;
    $('choose').disabled = mode === 'folder' ? !path || address.value !== path : !picked.size;
    $('picked').textContent = mode === 'add' ? picked.size + ' selected' :
      mode === 'open' && picked.size ? base([...picked][0]) : '';
  }
  function select(path) {
    if (state.mode === 'add') state.picked.add(path);
    else if (state.mode === 'open') {
      state.picked.clear();
      state.picked.add(path);
    }
    status();
  }

  function draw(entries) {
    const { mode, path, picked } = state;
    const list = $('files');
    const fragment = document.createDocumentFragment();
    for (const entry of entries) {
      if (typeof entry.name !== 'string' || !entry.name || /[\/\0]/.test(entry.name) ||
          ['.', '..'].includes(entry.name) || (path[0] !== '/' && entry.name.includes('\\'))) continue;
      const dir = entry.kind === 'dir';
      if (mode === 'folder' && !dir) continue;
      if (!dir && !['file', 'link'].includes(entry.kind)) continue;
      const full = join(path, entry.name);
      const row = item(entry.name, entry.kind);
      row.selected = picked.has(full);
      if (entry.kind === 'file') {
        const bytes = part('span', 'end', size(entry.size));
        bytes.className = 'size';
        row.append(bytes);
      }
      const toggle = mode === 'add' && check(row, full, picked, status);
      row.addEventListener('click', event => {
        if (event.target !== row) return;
        if (dir) navigate(full);
        else if (toggle) toggle();
        else {
          select(full);
          for (const other of list.children) other.selected = other === row;
        }
      });
      if (mode === 'open' && !dir) row.addEventListener('dblclick', () => { select(full); accept(); });
      fragment.append(row);
    }
    list.replaceChildren(fragment);
    $('picker-empty').hidden = !!list.childElementCount;
    $('picker-empty').textContent = mode === 'folder' ? 'No subfolders' : 'No files or folders';
    $('choices').scrollTop = 0;
  }

  function reset() {
    state.path = '';
    $('files').replaceChildren();
    $('picker-error').hidden = true;
    $('picker-empty').hidden = false;
    $('picker-empty').textContent = 'Loading…';
    $('forward').disabled = $('back').disabled = $('parent').disabled = true;
    $('choose').disabled = true;
  }
  function fail(id, error, retry) {
    if (id !== request) return;
    $('picker-empty').hidden = true;
    $('picker-error').hidden = false;
    const login = [ErrorCode.DENIED, ErrorCode.CANCELED].includes(error.code);
    $('picker-message').textContent = login ? message(ArchivesError.LOGIN) : message(error.code);
    $('retry').textContent = login ? 'Admin login' : 'Try again';
    $('retry').onclick = retry;
  }
  async function navigate(path, pages = ['']) {
    const id = ++request;
    if (state.mode === 'open') state.picked.clear();
    reset();
    address.value = path;
    try {
      const input = { path, limit: 100 };
      if (pages.at(-1)) input.after = pages.at(-1);
      const out = await call('list', input);
      if (id !== request) return;
      if (!absolute(out.path)) throw { code: ErrorCode.INVALID_INPUT };
      address.value = state.path = out.path;
      $('parent').disabled = parent(out.path) === out.path;
      $('back').disabled = pages.length < 2;
      $('back').onclick = () => navigate(out.path, pages.slice(0, -1));
      $('forward').disabled = !out.more;
      $('forward').onclick = () => navigate(out.path, [...pages, out.entries.at(-1).name]);
      draw(out.entries);
      status();
    } catch (error) { fail(id, error, () => navigate(path, pages)); }
  }
  async function load(path) {
    const id = ++request;
    reset();
    state.picked.clear();
    roots.replaceChildren();
    try {
      const data = await call('roots', {});
      if (id !== request) return;
      roots.replaceChildren(new Option('Go to…', ''), new Option('Home', data.home),
        ...data.roots.filter(absolute).map(root => new Option(root, root)));
      roots.value = '';
      navigate(path || data.home);
    } catch (error) { fail(id, error, () => load(path)); }
  }
  function accept() {
    if ($('choose').disabled) return;
    const result = { device: device.value, path: state.path, paths: [...state.picked] };
    dialog.close();
    state.done(result);
  }
  dialog.addEventListener('close', () => { request++; });
  $('choose').onclick = accept;
  $('go').onsubmit = event => { event.preventDefault(); navigate(address.value); };
  address.addEventListener('input', status);
  $('parent').onclick = () => navigate(parent(state.path));
  device.addEventListener('change', () => load());
  roots.addEventListener('change', () => {
    if (roots.value) navigate(roots.value);
    roots.value = '';
  });

  return (mode, initial, fixed, done) => {
    const options = devices().filter(d => !fixed || d.id === initial.device);
    if (!options.length) {
      nodi.notices.show({ kind: 'error', text: message(ArchivesError.MISSING) });
      return;
    }
    state = { mode, done, picked: new Set() };
    dialog.heading = titles[mode];
    $('choose').textContent = actions[mode];
    $('picked').textContent = '';
    device.replaceChildren(...options.map(d => new Option(d.name + (d.self ? ' (This device)' : d.online ? '' : ' (Offline)'), d.id)));
    device.value = options.find(d => d.id === initial.device)?.id ||
      options.find(d => d.self)?.id || options.find(d => d.online)?.id || options[0].id;
    device.disabled = fixed;
    dialog.showModal();
    load(device.value === initial.device ? initial.path : '');
  };
}
