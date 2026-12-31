const byId = id => document.getElementById(id);
const list = byId('list');

function label(element, text) {
  if (element.textContent !== text) element.textContent = element.title = text;
}

function size(bytes) {
  let n = bytes;
  let unit = 0;
  while (n >= 1000 && unit < 4) {
    n /= 1000;
    unit++;
  }
  return Number(n.toFixed(2)) + ' ' + ['B', 'kB', 'MB', 'GB', 'TB'][unit];
}

function names(row) {
  if (row.tags.length) return row.tags.join('\n');
  return row.digests.join('\n') || 'Untagged';
}

function template(id) {
  return byId(id).content.firstElementChild.cloneNode(true);
}

function container(node, row, stats, busy) {
  const running = row.state === 'running';
  const active = running || ['paused', 'restarting', 'removing'].includes(row.state);
  label(node.querySelector('.name'), row.name);
  label(node.querySelector('.image'), row.image);
  label(node.querySelector('.ports'), row.ports);
  const status = node.querySelector('ui-status');
  label(status.querySelector('span'), row.status || row.state);
  if (row.status.includes('(unhealthy)') || row.state === 'dead') status.variant = 'danger';
  else if (running) status.variant = 'positive';
  else if (active) status.variant = 'caution';
  else status.removeAttribute('variant');

  const metric = running && (stats?.get(row.id) || stats?.get(row.id.slice(0, 12)));
  const empty = running && !stats ? '…' : '—';
  const cpu = node.querySelector('.cpu');
  const memory = node.querySelector('.memory');
  cpu.textContent = metric?.cpu || empty;
  cpu.title = 'CPU ' + cpu.textContent;
  memory.textContent = metric?.memory?.split(' / ')[0] || empty;
  memory.title = 'Memory ' + (metric?.memory || empty);

  node.querySelector('[data-action="run"]').disabled = !running || busy;
  node.querySelector('ui-menu-button').disabled = busy;
  node.querySelector('[value="start"]').hidden = active;
  node.querySelector('[value="stop"]').hidden = !active;
  node.querySelector('[value="restart"]').disabled = !running;
  node.querySelector('[value="rm"]').disabled = active;
}

function image(node, row, busy) {
  label(node.querySelector('.name'), names(row));
  const shortId = node.querySelector('code');
  shortId.textContent = row.id.slice(7, 19);
  shortId.title = row.id;
  const status = node.querySelector('ui-status');
  status.textContent = row.used ? 'In use' : 'Unused';
  if (row.used) status.variant = 'positive';
  else status.removeAttribute('variant');
  label(node.querySelector('.size'), size(row.size));
  const remove = node.querySelector('[data-action="remove"]');
  remove.disabled = row.used || busy;
  remove.title = row.used ? 'A container uses this image' : 'Remove image';
}

export function showMessage(text, retry = false) {
  list.replaceChildren();
  byId('message').textContent = text;
  byId('retry').hidden = !retry;
  byId('empty').hidden = false;
  byId('summary').textContent = '';
  byId('unused').hidden = true;
}

export function render(rows, images, stats, busy) {
  const query = byId('search').value.trim().toLowerCase();
  const entries = rows.filter(row => {
    const fields = images ? [row.id, names(row)] :
      [row.id, row.project, row.name, row.image, row.ports, row.state, row.status];
    return fields.some(value => value.toLowerCase().includes(query));
  });
  const groups = new Map();
  for (const row of entries) {
    const key = images ? '' : row.project;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(row);
  }

  // Keep the controls in place during polling, including the open menu.
  const old = new Map(Array.from(list.children, node => [node.dataset.key, node]));
  let next = list.firstChild;
  function place(key, create) {
    const node = old.get(key) || create();
    old.delete(key);
    node.dataset.key = key;
    if (node !== next) list.insertBefore(node, next);
    next = node.nextSibling;
    return node;
  }

  const projects = [...groups.keys()].sort((a, b) => !a ? 1 : !b ? -1 : a.localeCompare(b));
  for (const project of projects) {
    if (!images) {
      const header = place('group-' + project, () => document.createElement('h3'));
      header.className = 'clip';
      label(header, project || 'No Compose project');
    }
    for (const row of groups.get(project)) {
      const node = place(row.id, () => template(images ? 'image-row' : 'container-row'));
      if (images) image(node, row, busy);
      else container(node, row, stats, busy);
    }
  }
  for (const node of old.values()) node.remove();

  const noun = images ? 'image' : 'container';
  if (!entries.length) showMessage(query ? 'No matches.' : 'No ' + noun + 's on this device.');
  else byId('empty').hidden = true;
  const total = rows.length;
  const detail = images ? rows.filter(row => !row.used).length + ' unused' :
    rows.filter(row => row.state === 'running').length + ' running';
  byId('summary').textContent = (query ? entries.length + ' of ' : '') +
    total + ' ' + noun + (total === 1 ? '' : 's') + ' · ' + detail;
  byId('unused').hidden = !images;
  byId('unused').disabled = busy || !rows.some(row => !row.used);
}

export function confirmRemoval(deviceName, selected, images, accept) {
  const dialog = byId('confirm');
  const count = selected.length;
  const noun = images ? 'image' + (count === 1 ? '' : 's') : 'container';
  dialog.setAttribute('heading', 'Remove ' + noun + '?');
  const total = selected.reduce((sum, row) => sum + (row.size || 0), 0);
  byId('description').textContent = images
    ? count + ' ' + noun + ' on ' + deviceName + ' · ' + size(total) + ' total. Shared layers may use less space.'
    : 'Remove this container from ' + deviceName + '? Volumes will be kept.';
  byId('targets').replaceChildren(...selected.map(row => {
    const item = document.createElement('li');
    item.textContent = images ? names(row) + '\n' + row.id.slice(7, 19) + ' · ' + size(row.size) : row.name;
    return item;
  }));
  byId('cancel').onclick = () => dialog.close();
  byId('remove').onclick = () => {
    dialog.close();
    accept();
  };
  dialog.showModal();
}
