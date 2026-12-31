import { join } from '../backend/model.js';
import { nodi, el, button, errorText } from './common.js';

export function browse(device, foldersOnly, choose) {
  const request = (operation, input = {}) => nodi.devices.call({
    device, capability: 'system.files', version: 1, operation, input,
  });
  const paths = new Map();
  const tree = el('ui-tree', { 'aria-label': 'Files and folders' });
  const status = el('ui-empty', {}, 'Loading…');
  const use = button('Choose', accept, { slot: 'actions', variant: 'primary', disabled: true });
  const dialog = el('ui-dialog', { heading: foldersOnly ? 'Choose a folder' : 'Choose a file or folder' },
    status, tree, button('Cancel', () => dialog.close(), { slot: 'actions' }), use);
  document.body.append(dialog);
  dialog.addEventListener('close', () => dialog.remove(), { once: true });
  dialog.showModal();

  function accept() {
    const path = paths.get(tree.value);
    if (path) {
      choose(path);
      dialog.close();
    }
  }

  async function roots() {
    status.replaceChildren('Loading…');
    tree.hidden = true;
    try {
      const { home, roots } = await request('roots');
      const items = [];
      for (const path of new Set([home, ...roots])) {
        if (typeof path !== 'string' || !path) continue;
        const id = String(items.length);
        items.push({ id, text: path, icon: path === home ? 'house' : 'hard-drive', expandable: true });
        paths.set(id, path);
      }
      status.hidden = !!items.length;
      tree.hidden = !items.length;
      status.replaceChildren('No folders available.');
      tree.setChildren(null, items);
    } catch (error) {
      status.replaceChildren(errorText(error), button('Try again', roots, { slot: 'actions' }));
    }
  }

  async function list(id) {
    const path = paths.get(id);
    const items = [];
    let after;
    try {
      do {
        const page = await request('list', after ? { path, after } : { path });
        if (!dialog.open) return;
        for (const entry of page.entries) {
          const folder = entry.kind === 'dir';
          if (!folder && (foldersOnly || entry.kind !== 'file')) continue;
          if (typeof entry.name !== 'string') continue;
          const child = join(path, entry.name);
          const key = id + '/' + entry.name;
          items.push({ id: key, text: entry.name, icon: folder ? 'folder' : 'file', expandable: folder });
          paths.set(key, child);
        }
        after = page.more && page.entries.at(-1)?.name;
        tree.setChildren(id, items);
      } while (after);
    } catch (error) {
      tree.setError(id, errorText(error) + ' Try again');
    }
  }

  tree.addEventListener('expand', ({ detail }) => { if (!detail.loaded) list(detail.id); });
  tree.addEventListener('change', () => { use.disabled = !paths.has(tree.value); });
  tree.addEventListener('open', accept);
  roots();
}
