import { fileName, files, isPDF, message, validFile } from './files.js';

export const element = (tag, label) => {
  const node = document.createElement(tag);
  if (label) node.textContent = label;
  return node;
};

export function empty(text, action, label = 'Try again') {
  const box = element('ui-empty', text);
  if (action) {
    const button = element('ui-button', label);
    button.slot = 'actions';
    button.onclick = action;
    box.append(button);
  }
  return box;
}

export function row(title, action, detail) {
  const item = element('ui-list-item', title);
  item.title = title;
  if (action) {
    item.interactive = true;
    item.onclick = action;
  }
  if (detail) {
    const subtitle = element('span', detail);
    subtitle.slot = 'subtitle';
    item.append(subtitle);
  }
  return item;
}

export function library(nodi, history, open) {
  const recent = document.querySelector('#recent');
  const browser = document.querySelector('#browser');
  const select = document.querySelector('#device');
  const mode = document.querySelector('#mode');
  let devices = [];
  let request;

  function refresh() {
    if (document.querySelector('#home').hidden) return;
    const list = element('ui-list');
    for (const item of history.entries) {
      const device = devices.find(d => d.id === item.device);
      const detail = (device?.name || 'Unknown device') + ' · ' + item.path;
      const entry = row(fileName(item.path), () => open(item), detail);
      entry.title = detail;
      const page = element('span', (isPDF(item.path) ? 'Page ' : 'Chapter ') + (item.index + 1));
      page.slot = 'end';
      const icon = element('ui-icon');
      icon.slot = 'icon';
      icon.setAttribute('name', 'file-text');
      entry.append(page, icon);
      list.append(entry);
    }
    recent.replaceChildren(list.childElementCount ? list :
      empty('No recent documents', () => show('browse'), 'Browse files'));
  }

  async function browse() {
    request?.abort();
    request = new AbortController();
    const { signal } = request;
    const device = select.value;
    browser.replaceChildren(empty('Loading folders…'));
    if (!device) {
      browser.replaceChildren(empty('No devices available.', load));
      return;
    }
    try {
      const { home, roots } = await files(nodi, device, 'roots', {}, signal);
      if (signal.aborted) return;
      const tree = element('ui-tree');
      tree.setAttribute('aria-label', 'Folders and documents');
      const paths = new Map();
      function item(path, text, expandable) {
        const id = String(paths.size + 1);
        paths.set(id, path);
        return { id, text, expandable, icon: expandable ? 'folder' : 'file-text' };
      }
      const initial = [...new Set([home, ...roots])].filter(path => typeof path === 'string' && path)
        .map(path => item(path, path === home ? 'Home · ' + path : path, true));
      if (!initial.length) {
        browser.replaceChildren(empty('No folders available.', browse));
        return;
      }
      browser.replaceChildren(tree);
      tree.setChildren(null, initial);
      tree.addEventListener('open', ({ detail }) => {
        const ref = { path: paths.get(detail.id), device };
        if (validFile(ref)) open(ref);
      });
      tree.addEventListener('expand', async ({ detail: { id, loaded } }) => {
        if (loaded) return;
        const path = paths.get(id);
        const children = [];
        let after;
        try {
          for (;;) {
            const data = await files(nodi, device, 'list', after ? { path, after } : { path }, signal);
            if (signal.aborted) return;
            const separator = /^[a-z]:/i.test(data.path) ? '\\' : '/';
            const prefix = data.path.endsWith(separator) ? data.path : data.path + separator;
            for (const { name, kind, to } of data.entries) {
              if (typeof name !== 'string' || !name || name.includes(separator) || ['.', '..'].includes(name)) continue;
              const child = prefix + name;
              const type = kind === 'link' ? to : kind;
              if (type === 'dir' || (type === 'file' && validFile({ path: child, device }))) {
                children.push(item(child, name, type === 'dir'));
              }
            }
            const sort = new Intl.Collator(undefined, { numeric: true });
            children.sort((a, b) => b.expandable - a.expandable || sort.compare(a.text, b.text));
            tree.setChildren(id, children);
            if (!data.more || !data.entries.length) break;
            after = data.entries.at(-1).name;
          }
          if (!children.length) tree.setChildren(id, [{ id: 'empty-' + id, text: 'No documents' }]);
        } catch (error) {
          if (!signal.aborted) tree.setError(id, message(error));
        }
      });
    } catch (error) {
      if (!signal.aborted) browser.replaceChildren(empty(message(error), browse));
    }
  }

  function update(list) {
    const before = select.value;
    devices = list;
    select.replaceChildren(...list.map(d => new Option(d.name + (d.self ? ' (This device)' : d.online ? '' : ' (Offline)'), d.id)));
    select.value = list.find(d => d.id === before)?.id || list.find(d => d.self)?.id || list[0]?.id || '';
    refresh();
    if (select.value !== before && !browser.hidden && !document.querySelector('#home').hidden) browse();
  }
  async function load() {
    try { update(await nodi.devices.list()); }
    catch (error) { browser.replaceChildren(empty(message(error), load)); }
  }
  function show(value = 'recent') {
    mode.value = value;
    browser.hidden = select.hidden = value !== 'browse';
    recent.hidden = !browser.hidden;
    request?.abort();
    if (browser.hidden) refresh();
    else browse();
  }
  mode.addEventListener('change', () => show(mode.value));
  select.addEventListener('change', browse);
  nodi.devices.subscribe(update);
  return { show, load, refresh, leave: () => request?.abort(), has: id => devices.some(d => d.id === id) };
}
