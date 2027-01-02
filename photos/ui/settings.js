import { ErrorCode } from '/sdk/nodi.js';
import { $, call, explain, files, icon } from './api.js';

const dialog = $('#folders'), target = $('#target'), path = $('#path');
const tree = $('#tree'), problem = $('#problem'), add = $('#add');

export function settings(devices, startDevice, changed) {
  let controller;
  let saving = false;
  const current = () => devices().find(d => d.id === target.value);
  const paths = new Map();

  function error(text, retry, login = false) {
    problem.hidden = !text;
    problem.querySelector('span').textContent = text;
    const button = problem.querySelector('ui-button');
    button.hidden = !retry;
    button.textContent = login ? 'Admin login' : 'Try again';
    button.onclick = retry || null;
  }

  function controls() {
    add.disabled = saving || !path.value || !current()?.available;
    target.disabled = saving;
    $('#done').disabled = saving;
    for (const button of $('#included').querySelectorAll('ui-button')) button.disabled = saving;
  }

  function included(device) {
    $('#included').replaceChildren(...device.folders.map(folder => {
      const row = document.createElement('div');
      row.className = 'included';
      const label = document.createElement('span');
      label.textContent = label.title = folder.path;
      label.className = 'folder-name';
      const remove = document.createElement('ui-button');
      remove.setAttribute('size', 'small');
      remove.setAttribute('variant', 'text');
      remove.textContent = 'Remove';
      remove.title = 'Remove from Photos and clear cached thumbnails';
      remove.onclick = () => save('remove', { id: folder.id });
      row.append(icon('folder'), label, remove);
      return row;
    }));
  }

  async function save(operation, input) {
    const device = current();
    if (saving || !device?.available) return;
    saving = true;
    controls();
    error('');
    try {
      const reply = await call(device.id, operation, input);
      if (operation === 'add') {
        if (!device.folders.some(folder => folder.id === reply.id)) device.folders.push({ id: reply.id, path: input.path });
        path.value = '';
      } else {
        device.folders = device.folders.filter(folder => folder.id !== input.id);
      }
      included(device);
      changed(device);
    } catch (err) {
      error(explain(err, 'Couldn’t update photo folders.'), () => save(operation, input));
    } finally {
      saving = false;
      controls();
    }
  }

  function entry(id, text, full) {
    paths.set(id, full);
    return { id, text, expandable: true, icon: 'folder' };
  }

  async function roots() {
    controller?.abort();
    controller = new AbortController();
    const { signal } = controller;
    const device = current();
    path.value = '';
    paths.clear();
    tree.setChildren(null, []);
    included(device);
    controls();
    error('');
    if (!device.online) return error('This device is offline.');
    if (!device.available) {
      const failure = await startDevice(device, true);
      if (signal.aborted) return;
      if (failure) {
        const reason = failure.code === ErrorCode.NOT_FOUND ? 'Photos is unavailable on this system.' : explain(failure);
        return error(reason, roots, [ErrorCode.DENIED, ErrorCode.CANCELED].includes(failure.code));
      }
      if (!device.available) return;
      included(device);
      controls();
    }
    try {
      const result = await files(device.id, 'roots', {}, signal);
      if (signal.aborted) return;
      const all = [...new Set([result.home, ...result.roots].filter(p => typeof p === 'string' && p))];
      tree.setChildren(null, all.map((p, i) => entry(String(i), p, p)));
    } catch (err) {
      if (!signal.aborted) error(explain(err, 'Can’t list folders.'), roots);
    }
  }

  tree.addEventListener('expand', async ({ detail: { id, loaded } }) => {
    if (loaded) return;
    const device = current();
    const { signal } = controller;
    const folder = paths.get(id);
    const sep = folder.startsWith('/') ? '/' : '\\';
    const children = [];
    let after;
    try {
      for (;;) {
        const input = after === undefined ? { path: folder } : { path: folder, after };
        const page = await files(device.id, 'list', input, signal);
        if (signal.aborted) return;
        for (const row of page.entries) {
          if (row.kind !== 'dir' || typeof row.name !== 'string') continue;
          const full = folder + (folder.endsWith(sep) ? '' : sep) + row.name;
          children.push(entry(id + '/' + children.length, row.name, full));
        }
        if (!page.more) break;
        after = page.entries.at(-1).name;
      }
      tree.setChildren(id, children);
    } catch (err) {
      if (!signal.aborted) tree.setError(id, explain(err, 'Can’t list this folder.'));
    }
  });
  tree.addEventListener('change', () => {
    path.value = paths.get(tree.value) || '';
    controls();
  });
  target.addEventListener('change', roots);
  path.addEventListener('input', controls);
  add.onclick = () => save('add', { path: path.value });
  $('#done').onclick = () => dialog.close();
  dialog.addEventListener('cancel', event => { if (saving) event.preventDefault(); });
  dialog.addEventListener('close', () => controller?.abort());

  return () => {
    const list = devices();
    if (!list.length) return;
    target.replaceChildren(...list.map(d => new Option(d.name + (d.self ? ' (This device)' : d.online ? '' : ' (Offline)'), d.id)));
    target.value = $('#device').value || list.find(d => d.available)?.id || list[0].id;
    dialog.showModal();
    roots();
  };
}
