import { $, files, list, parent, join, validName, validPath, explain } from './files.js';

export function destination(original, current, alreadyOpen) {
  const dialog = $('#destination');
  const device = $('#save-device');
  const name = $('#save-name');
  const folders = $('#folders');
  const save = $('#save-here');
  const error = $('#save-error');
  const source = $('#devices');
  device.replaceChildren(...Array.from(source.options, option => new Option(option.text, option.value)));
  device.value = source.value;
  name.value = original;
  let folder, request, result;

  function showError(text) {
    error.textContent = text;
    error.hidden = !text;
  }

  function item(text, path) {
    const row = document.createElement('ui-list-item');
    row.interactive = true;
    const icon = document.createElement('ui-icon');
    icon.name = 'folder';
    icon.slot = 'icon';
    row.append(icon, text);
    row.onclick = () => load(path);
    folders.append(row);
  }

  async function load(path) {
    request?.abort();
    request = new AbortController();
    const { signal } = request;
    folder = path;
    save.disabled = true;
    $('#save-up').disabled = !path;
    $('#save-folder').textContent = $('#save-folder').title = path || 'Locations';
    showError('');
    folders.replaceChildren();
    try {
      if (!path) {
        const { home, roots } = await files(device.value, 'roots', {}, signal);
        if (signal.aborted) return;
        for (const root of new Set([home, ...roots])) {
          if (validPath(root)) item(root === home ? 'Home · ' + root : root, root);
        }
        return;
      }
      const entries = await list(device.value, path, signal);
      if (signal.aborted) return;
      for (const entry of entries) if (entry.expandable) item(entry.text, entry.id);
      save.disabled = false;
    } catch (e) {
      if (!signal.aborted) showError(explain(e));
    }
  }

  device.onchange = $('#save-home').onclick = () => load();
  $('#save-up').onclick = () => load(parent(folder));
  $('#save-cancel').onclick = () => dialog.close();
  save.onclick = () => {
    const path = join(folder, name.value);
    if (!validName(name.value) || !validPath(path)) return showError('Enter a file name.');
    const file = { device: device.value, path };
    if (alreadyOpen(file)) return showError('This file is already open.');
    result = file;
    dialog.close();
  };
  return new Promise(resolve => {
    dialog.addEventListener('close', () => {
      request?.abort();
      resolve(result);
    }, { once: true });
    dialog.showModal();
    load(current && current.device === device.value ? current.path : null);
  });
}
