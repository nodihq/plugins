// Directory paths always use the target device's separators.
export function folderPicker({ $, nodi, message, banner }) {
  const dialog = $('browser');
  let device, current, home, separator, root;
  let generation = 0;
  function request(operation, input) {
    return nodi.devices.call({ device, capability: 'system.files', version: 1, operation, input });
  }
  async function list(path) {
    const seq = ++generation;
    current = path;
    $('path').textContent = path;
    root = separator === '/' ? '/' : path.slice(0, 3);
    $('roots').value = root;
    $('up').disabled = path === root;
    $('use').disabled = true;
    $('folders').textContent = 'Loading…';
    banner(dialog);
    try {
      let after;
      const dirs = [];
      while (true) {
        const page = await request('list', after ? { path, after } : { path });
        if (seq !== generation) return;
        for (const entry of page.entries) {
          if (typeof entry.name === 'string' && (entry.kind === 'dir' || entry.to === 'dir')) dirs.push(entry.name);
        }
        if (!page.more) break;
        after = page.entries.at(-1).name;
      }
      $('folders').replaceChildren();
      for (const name of dirs.sort((a, b) => a.localeCompare(b))) {
        const item = document.createElement('ui-list-item');
        item.setAttribute('interactive', '');
        const icon = document.createElement('ui-icon');
        icon.slot = 'icon';
        icon.setAttribute('name', 'folder');
        const text = document.createElement('span');
        text.className = 'folder-name';
        text.textContent = text.title = name;
        item.append(icon, text);
        item.onclick = () => list(path + (path.endsWith(separator) ? '' : separator) + name);
        $('folders').append(item);
      }
      if (!dirs.length) $('folders').textContent = 'No subfolders';
      $('use').disabled = false;
    } catch (error) {
      if (seq !== generation) return;
      $('folders').replaceChildren();
      banner(dialog, message(error), () => list(path));
    }
  }
  async function start() {
    const seq = ++generation;
    $('folders').textContent = 'Loading…';
    $('path').textContent = '';
    $('roots').replaceChildren();
    $('use').disabled = $('up').disabled = $('home').disabled = true;
    banner(dialog);
    try {
      const result = await request('roots', {});
      if (seq !== generation) return;
      const roots = result.roots.filter(path => typeof path === 'string');
      home = typeof result.home === 'string' ? result.home : roots[0];
      separator = home.startsWith('/') ? '/' : '\\';
      $('home').disabled = false;
      $('roots').hidden = roots.length <= 1;
      $('roots').replaceChildren(...roots.map(path => new Option(path, path)));
      list($('folder').value || home);
    } catch (error) {
      if (seq === generation) banner(dialog, message(error), start);
    }
  }
  $('home').onclick = () => list(home);
  $('roots').onchange = () => list($('roots').value);
  $('up').onclick = () => {
    const parent = current.slice(0, current.lastIndexOf(separator));
    list(parent.length < root.length ? root : parent);
  };
  $('use').onclick = () => {
    $('folder').value = current;
    dialog.close();
  };
  dialog.addEventListener('close', () => { generation++; });
  $('browse').onclick = () => {
    device = $('target').value;
    dialog.showModal();
    start();
  };
}
