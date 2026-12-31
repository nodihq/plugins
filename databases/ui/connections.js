import { ErrorCode } from '/sdk/nodi.js';
import { $, nodi, el, options, call, read, hosts, message, error, issue, banner, button } from './sdk.js';

const engines = {
  postgres: ['PostgreSQL', 5432], mysql: ['MySQL / MariaDB', 3306], sqlite: ['SQLite'],
  sqlserver: ['SQL Server', 1433], oracle: ['Oracle', 1521], clickhouse: ['ClickHouse', 9000],
};
const dialog = $('#profile'), form = $('#settings');
const fields = Object.fromEntries([...form.querySelectorAll('[name]')].map(input => [input.name, input]));
const picker = $('#picker'), device = $('#device'), filename = $('#filename'), list = $('#entries');
const windowsPath = path => /^[a-z]:[\\/]/i.test(path);
function join(path, name) {
  const sep = windowsPath(path) ? '\\' : '/';
  return path + (path.endsWith(sep) ? '' : sep) + name;
}
function parent(path) {
  const win = windowsPath(path), offset = win ? 3 : 1;
  if (path.length <= offset) return '';
  return path.slice(0, Math.max(offset, path.lastIndexOf(win ? '\\' : '/')));
}
function choose(deviceID, forExport, done) {
  let folder = '', generation = 0;
  options(device, hosts(), deviceID);
  device.disabled = !forExport;
  filename.hidden = !forExport;
  filename.value = 'result.csv';
  picker.heading = forExport ? 'Export CSV' : 'Choose a SQLite file';
  $('#pick').textContent = forExport ? 'Export' : 'Open';
  $('#pick').hidden = $('#download').hidden = !forExport;
  const files = (operation, input) => nodi.devices.call({
    device: device.value, capability: 'system.files', version: 1, operation, input,
  });
  function item(name, directory, run) {
    const entry = el('ui-list-item');
    entry.setAttribute('interactive', '');
    const glyph = el('ui-icon');
    glyph.slot = 'icon';
    glyph.name = directory ? 'folder' : 'file';
    entry.append(glyph, el('span', name, 'label'));
    entry.onclick = run;
    list.append(entry);
  }
  function select(path) { picker.close(); done(device.value, path); }
  async function load(path, after) {
    const gen = ++generation;
    banner($('#picker-message'), '');
    if (!after) {
      list.replaceChildren();
      folder = '';
      $('#pick').disabled = true;
      $('#up').disabled = !path;
      $('#folder').textContent = path || 'Locations';
      $('#folder').title = path;
    }
    try {
      if (!path) {
        const { home, roots } = await files('roots', {});
        if (gen !== generation) return;
        for (const loc of new Set([home, ...roots])) {
          if (typeof loc === 'string') item(loc === home ? 'Home · ' + loc : loc, true, () => load(loc));
        }
        return;
      }
      const page = await files('list', { path, ...(after ? { after } : {}) });
      if (gen !== generation) return;
      folder = path;
      $('#pick').disabled = false;
      for (const f of page.entries) {
        if (typeof f.name !== 'string') continue;
        const kind = f.to || f.kind;
        const full = join(path, f.name);
        if (kind === 'dir') item(f.name, true, () => load(full));
        else if (!forExport && kind === 'file') item(f.name, false, () => select(full));
      }
      if (page.more) {
        const next = button('Load more', () => { next.remove(); load(path, page.entries.at(-1).name); });
        list.append(next);
      }
      if (!list.childElementCount) list.append(el('ui-empty', 'No items here.'));
    } catch (e) {
      if (gen !== generation) return;
      banner($('#picker-message'), e.code === ErrorCode.NOT_FOUND ? 'The folder was not found.' : message(e));
      const retry = button('Try again', () => { retry.remove(); load(path, after); });
      list.append(retry);
    }
  }
  $('#home').onclick = () => load('');
  $('#up').onclick = () => load(parent(folder));
  device.onchange = () => load('');
  $('#pick').onclick = $('#download').onclick = event => {
    const download = event.currentTarget === $('#download');
    const name = filename.value.trim();
    if (!name || name === '.' || name === '..' || /[\\/\0]/.test(name)) {
      banner($('#picker-message'), 'Enter a file name.'); return;
    }
    if (download) {
      picker.close();
      done(null, name);
    } else if (folder) select(join(folder, name));
  };
  picker.addEventListener('close', () => { generation++; }, { once: true });
  picker.showModal();
  load('');
}

async function downloadCSV(panel, name, content, retry = false) {
  panel.querySelector('.csv-ready')?.remove();
  try {
    await nodi.files.download({ name, content });
  } catch (e) {
    if (e.code === ErrorCode.CANCELED) return;
    if (e.code !== ErrorCode.DENIED || retry) return error(issue('Cannot download.'));
    const ready = el('ui-banner', 'The file is ready.', 'csv-ready');
    const save = button('Download', () => downloadCSV(panel, name, content, true));
    const glyph = el('ui-icon');
    glyph.name = 'download';
    save.prepend(glyph);
    const close = button('Close', () => ready.remove());
    save.slot = close.slot = 'actions';
    ready.append(save, close);
    panel.prepend(ready);
  }
}

export function exportCSV(panel, ref, input, busy = () => {}) {
  panel.querySelector('.csv-ready')?.remove();
  choose(ref.device, true, async (destination, path) => {
    const abort = new AbortController();
    const notice = nodi.notices.show({ kind: 'progress', text: 'Exporting CSV…', progress: null,
      actions: [{ label: 'Cancel', run: () => abort.abort() }] });
    busy(true);
    try {
      const chunks = [];
      const target = destination ? { destination, path } : { download: true };
      let result;
      await read(ref.device, 'export', { ...input, ...target }, out => {
        if (out.chunk) chunks.push(Uint8Array.from(atob(out.chunk), c => c.charCodeAt(0)));
        else result = out;
      }, abort.signal);
      if (abort.signal.aborted) return;
      if (result?.ready) await downloadCSV(panel, path, new Blob(chunks, { type: 'text/csv' }));
      else if (result?.saved) nodi.notices.show({ kind: 'done', text: 'CSV exported.' });
      else throw issue('The connection closed unexpectedly.');
    } catch (e) {
      if (!abort.signal.aborted) error(e, () => exportCSV(panel, ref, input, busy));
    } finally { notice.close(); busy(false); }
  });
}

export function configure(current, onSaved) {
  const f = fields;
  options(f.device, hosts(), current?.device);
  f.device.disabled = !!current;
  options(f.kind, Object.entries(engines).map(([id, [name]]) => [id, name]), current?.kind);
  for (const name of ['name', 'host', 'database', 'user', 'secret', 'path']) f[name].value = current?.[name] || '';
  f.tls.value = current?.tls || 'on';
  f.secret.placeholder = current ? 'Keep existing' : '';
  function engine() {
    const local = f.kind.value === 'sqlite';
    $('#network').hidden = local;
    $('#local').hidden = !local;
    $('#db-field').label = f.kind.value === 'oracle' ? 'Service name' : 'Database';
    f.port.value = String(engines[f.kind.value]?.[1] || '');
    f.secret.value = '';
  }
  engine();
  if (current?.port) f.port.value = String(current.port);
  f.kind.onchange = engine;
  f.device.onchange = () => { f.path.value = ''; f.secret.value = ''; };
  $('#choose').onclick = () => choose(f.device.value, false, (_, path) => {
    f.path.value = path;
    if (!f.name.value) f.name.value = path.split(/[\\/]/).pop();
  });
  dialog.heading = current ? 'Edit connection' : 'New connection';
  banner($('#profile-message'), '');
  const cleanup = () => { f.secret.value = ''; };
  dialog.addEventListener('close', cleanup, { once: true });
  const attempt = async op => {
    const local = f.kind.value === 'sqlite';
    const profile = { id: current?.id || '', name: f.name.value.trim(), kind: f.kind.value };
    if (local) profile.path = f.path.value;
    else Object.assign(profile, { host: f.host.value.trim(), port: Number(f.port.value), database: f.database.value,
      user: f.user.value, secret: f.secret.value, tls: f.tls.value });
    const id = f.device.value;
    try {
      if (!id) throw issue('Choose a device.');
      if (current && !local && (current.host !== profile.host || current.port !== profile.port ||
        current.kind !== profile.kind) && !profile.secret) throw issue('Enter the password again for the new server.');
      $('#test').disabled = $('#store').disabled = true;
      const response = await call(id, op, { profile });
      if (op === 'test') banner($('#profile-message'), 'Connection successful.', false);
      else {
        dialog.close();
        onSaved({ ...response, device: id });
      }
    } catch (e) { banner($('#profile-message'), message(e)); }
    finally { $('#test').disabled = $('#store').disabled = false; }
  };
  $('#test').onclick = () => attempt('test');
  form.onsubmit = event => { event.preventDefault(); attempt('store'); };
  dialog.showModal();
}
