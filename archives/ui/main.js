import { connect, ErrorCode } from '/sdk/nodi.js';
import { $, absolute, ArchivesError, base, check, connectTo, item, join, label, message, parent, part, receive, send, size, unlock } from './common.js';
import { makePicker } from './picker.js';
import { jobs } from './jobs.js';

const nodi = await connect();
const run = jobs(nodi);
const tabs = $('tabs');
const opened = new Map();
let current;
let sequence = 0;
let devices = [];
let composing = false;
let draft;
const pick = makePicker(nodi, () => devices);
const deviceName = id => devices.find(d => d.id === id)?.name || 'Unknown device';
const place = ({ device, path }) => deviceName(device) + ' · ' + path;
const date = new Intl.DateTimeFormat(undefined, { dateStyle: 'short', timeStyle: 'short' });

nodi.notices.attach($('app'), () => nodi.window.focus(current ? $('search') : $('open')));
for (const button of document.querySelectorAll('[data-dismiss]')) {
  button.onclick = () => button.closest('ui-dialog').close();
}

function panes() {
  tabs.hidden = composing || opened.size < 2;
  $('home').hidden = composing || !!current;
  $('browser').hidden = composing || !current;
  $('composer').hidden = !composing;
  const title = composing ? 'New archive' : current ? base(current.path) : 'Archives';
  const options = current && !composing ? { device: deviceName(current.device).slice(0, 200) } : {};
  nodi.window.setTitle(title.slice(0, 200), options).catch(() => {});
}

function release(a) {
  clearTimeout(a.timer);
  a.abort?.abort();
  a.stream?.close();
  a.abort = a.stream = null;
  a.notice?.close();
  a.notice = null;
}
function closeArchive(a) {
  release(a);
  a.pass = '';
  a.tab.remove();
  opened.delete(a.id);
  if (current === a) activate([...opened.values()].at(-1));
  else panes();
}
function activate(a) {
  current?.notice?.close();
  current = a;
  panes();
  if (!a) return;
  tabs.value = a.id;
  $('search').value = a.search;
  $('charset').value = a.encoding;
  render(a, true);
  if (a.error) showProblem(a);
  else if (!a.abort) browse(a);
  else if (a.stream && !a.page?.done) request(a);
}

function addArchive({ device, path }) {
  const same = [...opened.values()].find(a => a.device === device && a.path === path);
  if (same) { activate(same); return; }
  const id = String(++sequence);
  const tab = document.createElement('ui-tab');
  tab.value = id;
  tab.closable = true;
  label(tab, base(path));
  tabs.append(tab);
  const a = { id, tab, device, path, pass: '', encoding: 'auto', search: '', folder: '',
    offsets: [0], selected: new Set(), serial: 0 };
  opened.set(id, a);
  activate(a);
}

function openArchive() {
  pick('open', current ? { device: current.device, path: parent(current.path) } : {}, false,
    ({ device, paths }) => addArchive({ device, path: paths[0] }));
}
tabs.addEventListener('change', () => activate(opened.get(tabs.value)));
tabs.addEventListener('close', e => closeArchive(opened.get(e.detail.value)));
tabs.addEventListener('add', openArchive);
$('open').onclick = $('open-more').onclick = openArchive;
$('close').onclick = () => closeArchive(current);
function downloadError(error) {
  if (error.code === ErrorCode.CANCELED) return;
  const text = {
    [ErrorCode.BUSY]: 'Wait for another download to finish.',
    [ErrorCode.DENIED]: 'Permission denied.',
    [ErrorCode.UNAVAILABLE]: 'This device is unavailable.',
    [ErrorCode.NOT_FOUND]: 'The file is no longer there.',
  }[error.code] || 'Cannot download.';
  nodi.notices.show({ kind: 'error', text });
}

$('download').onclick = () => nodi.files.download({ device: current.device, paths: [current.path] }).catch(downloadError);
$('refresh').onclick = () => browse(current);

function showProblem(a) {
  if (current !== a || composing) return;
  a.notice?.close();
  const prompt = () => {
    a.notice?.close();
    unlock(base(a.path), !!a.pass, pass => { a.pass = pass; browse(a); }, () => {
      a.error = ErrorCode.CANCELED;
      render(a, true);
    });
  };
  const locked = a.error === ArchivesError.LOCKED;
  if (locked && nodi.window.selected &&
      ![...document.querySelectorAll('ui-dialog')].some(dialog => dialog.open) && !$('app').inert) {
    prompt();
    return;
  }
  if (!locked) return;
  a.notice = nodi.notices.show({
    kind: 'error', text: message(a.error),
    actions: [{ label: 'Unlock…', run: prompt }],
  });
}
function problem(a, reason) {
  release(a);
  a.error = reason;
  a.page = null;
  render(a, true);
  showProblem(a);
}
function request(a) {
  clearTimeout(a.timer);
  if (!a.stream) return;
  const id = ++a.serial;
  send(a.stream, { id, offset: a.offsets.at(-1), folder: a.folder, search: a.search })
    .catch(() => { if (a.stream && id === a.serial) problem(a, ErrorCode.UNAVAILABLE); });
}
async function browse(a) {
  release(a);
  a.selected.clear();
  a.offsets = [0];
  a.folder = a.search = a.error = '';
  a.page = null;
  if (a === current) $('search').value = '';
  render(a, true);
  const abort = a.abort = new AbortController();
  try {
    const stream = await connectTo(nodi, a.device, 'browse', {
      path: a.path, encoding: a.encoding, pass: a.pass,
    }, abort.signal);
    if (abort.signal.aborted) { stream.close(); return; }
    a.stream = stream;
    request(a);
    for await (const page of receive(stream)) {
      if (abort.signal.aborted) return;
      if (page.error) { problem(a, page.error); return; }
      if (page.id !== a.serial) continue;
      const redraw = !a.page || page.done || a.page.rows.length !== page.rows.length;
      a.page = page;
      render(a, redraw);
      if (!page.done && a === current) a.timer = setTimeout(() => request(a), 350);
    }
    if (!abort.signal.aborted) problem(a, ErrorCode.UNAVAILABLE);
  } catch (error) {
    if (!abort.signal.aborted) problem(a, error.code || ErrorCode.FAILED);
  }
}

function selection(a) {
  const count = a.selected.size;
  const page = a.page;
  const rows = page?.rows || [];
  const checked = rows.filter(row => a.selected.has(row.path)).length;
  $('select-page').checked = !!checked && checked === rows.length;
  $('select-page').indeterminate = !!checked && checked !== rows.length;
  $('select-page').disabled = !rows.length;
  $('clear').hidden = !count;
  const range = page?.total ? (a.offsets.at(-1) + 1) + '–' + (a.offsets.at(-1) + rows.length) + ' of ' + page.total : '0 items';
  const summary = !page?.done && !a.error ? 'Reading… ' + (page?.scanned || 0).toLocaleString() : range;
  label($('status'), [count && count + ' selected', a.error ? '' : summary, page?.format?.toUpperCase()].filter(Boolean).join(' · '));
  $('extract').textContent = count ? 'Extract selected…' : 'Extract all…';
  $('extract').disabled = $('all').disabled = !page?.done || !page?.scanned;
}

function render(a, redraw) {
  if (current !== a || composing) return;
  const page = a.page;
  label($('location'), a.search ? 'Search results' : a.folder || base(a.path));
  $('location').title = place(a) + (a.folder ? ' / ' + a.folder : '');
  $('up').disabled = !a.folder && !a.search;
  $('search').disabled = !!a.error;
  $('stop').hidden = $('scanning').hidden = !!a.error || !!page?.done;
  $('charset').hidden = page?.format !== 'zip';
  $('prev').disabled = a.offsets.length === 1;
  $('next').disabled = !page?.next;
  const rows = page?.rows || [];
  $('empty').hidden = !!rows.length;
  $('empty').textContent = a.error ? message(a.error) : !page?.done ? 'Reading archive…' :
    a.search ? 'No matching items' : a.folder ? 'Empty folder' : 'Empty archive';
  if (a.error && a.error !== ArchivesError.MISSING) {
    const again = part('ui-button', 'actions', a.error === ArchivesError.LOGIN ? 'Admin login' : 'Try again');
    again.onclick = () => browse(a);
    $('empty').append(again);
  }
  selection(a);
  if (!redraw) return;
  const fragment = document.createDocumentFragment();
  for (const entry of rows) {
    const row = item(a.search || entry.kind === 'unsafe' ? entry.path : base(entry.path), entry.kind);
    const isDir = entry.kind === 'dir';
    const when = entry.time && Number.isFinite(new Date(entry.time).getTime()) ? date.format(entry.time) : '';
    const bytes = part('span', 'end', isDir ? '' : size(entry.size));
    bytes.className = 'size';
    const modified = part('span', 'end', when);
    modified.className = 'date';
    row.title = entry.path;
    row.append(bytes, modified);
    if (when) row.append(part('span', 'subtitle', when));
    const toggle = check(row, entry.path, a.selected, () => selection(a));
    row.addEventListener('click', e => {
      if (e.target !== row) return;
      if (isDir) folder(entry.path);
      else toggle();
    });
    row.addEventListener('contextmenu', async event => {
      event.preventDefault();
      const items = [
        ...(isDir ? [{ id: 'open', label: 'Open folder' }] : []),
        { id: 'select', label: a.selected.has(entry.path) ? 'Deselect' : 'Select' },
        { id: 'extract', label: 'Extract…', disabled: !a.page?.done },
      ];
      const choice = await nodi.menu.open({ x: event.clientX, y: event.clientY, items }).catch(() => null);
      if (current !== a) return;
      if (choice === 'open') folder(entry.path);
      if (choice === 'select') toggle();
      if (choice === 'extract') extract(a, [entry.path]);
    });
    fragment.append(row);
  }
  $('entries').replaceChildren(fragment);
}

function move(reset = true, delay = 0) {
  if (reset) current.offsets = [0];
  current.page = null;
  current.serial++;
  clearTimeout(current.timer);
  $('prev').disabled = $('next').disabled = $('extract').disabled = $('all').disabled = true;
  $('entries').replaceChildren();
  $('scroll').scrollTop = 0;
  const a = current;
  if (delay) a.timer = setTimeout(() => request(a), delay);
  else request(a);
}
function folder(name) {
  current.folder = name;
  current.search = $('search').value = '';
  move();
}
$('up').onclick = () => folder(current.search ? current.folder : current.folder.split('/').slice(0, -1).join('/'));
$('prev').onclick = () => { current.offsets.pop(); move(false); };
$('next').onclick = () => { if (current.page?.next) { current.offsets.push(current.page.next); move(false); } };
$('stop').onclick = () => problem(current, ErrorCode.CANCELED);
$('search').addEventListener('input', () => {
  current.search = $('search').value.trim();
  move(true, 140);
});
$('charset').addEventListener('change', () => {
  current.encoding = $('charset').value;
  browse(current);
});
$('clear').onclick = () => { current.selected.clear(); render(current, true); };
$('select-page').addEventListener('change', () => {
  for (const row of current.page?.rows || []) {
    if ($('select-page').checked) current.selected.add(row.path);
    else current.selected.delete(row.path);
  }
  render(current, true);
});

function extract(a, paths, previous) {
  if (!a.page?.done) return;
  const stamp = a.page.stamp;
  const dialog = $('destination');
  const wrap = $('wrap');
  const name = $('folder');
  let target = previous?.target || { device: a.device, path: parent(a.path) };
  dialog.heading = paths.length ? 'Extract selected items' : 'Extract all';
  name.value = base(a.path).replace(/(?:\.tar\.(gz|xz|zst)|\.7z\.001|\.part\d+\.rar|\.[^.]+)$/i, '') || 'Archive';
  if (previous?.folder) name.value = previous.folder;
  wrap.checked = previous ? !!previous.folder : !a.page.single;
  function update() {
    label($('extract-path'), place(target));
    name.hidden = !wrap.checked;
    $('start').disabled = wrap.checked && (!name.value || /[\\/\0]/.test(name.value) || ['.', '..'].includes(name.value));
  }
  wrap.onchange = name.oninput = update;
  $('change').onclick = () => pick('folder', target, false, result => { target = result; update(); });
  $('start').onclick = () => {
    dialog.close();
    const input = { path: a.path, stamp, encoding: a.encoding, pass: a.pass,
      destination: target.path, remote: target.device === a.device ? '' : target.device,
      folder: wrap.checked ? name.value : '', all: !paths.length };
    const folder = input.folder;
    run({ device: a.device, operation: 'extract', input, paths, archive: a,
      retry: () => {
        if (composing) return;
        if (!opened.has(a.id)) { addArchive(a); return; }
        activate(a);
        extract(a, paths, { target, folder });
      } });
  };
  update();
  dialog.showModal();
}
$('extract').onclick = () => extract(current, [...current.selected]);
$('all').onclick = () => extract(current, []);

function validateDraft() {
  $('create').disabled = !draft.paths.size || !$('archive-name').value.trim() ||
    /[\\/\0]/.test($('archive-name').value) || ['.', '..'].includes($('archive-name').value);
}
function drawDraft() {
  label($('save-path'), place(draft));
  $('sources-label').textContent = deviceName(draft.device) + ' · ' + draft.paths.size + ' selected';
  validateDraft();
  $('sources').replaceChildren(...[...draft.paths].map(path => {
    const row = item(path, 'file');
    row.interactive = false;
    const remove = part('ui-button', 'end');
    remove.icon = true;
    remove.size = 'small';
    remove.setAttribute('aria-label', 'Remove ' + path);
    const icon = document.createElement('ui-icon');
    icon.name = 'x';
    remove.append(icon);
    remove.onclick = () => { draft.paths.delete(path); drawDraft(); };
    row.append(remove);
    return row;
  }));
}
function startDraft() {
  pick('add', current ? { device: current.device, path: parent(current.path) } : {}, false, result => {
    draft = { ...result, path: parent(result.paths[0]), paths: new Set(result.paths) };
    composing = true;
    $('archive-name').value = draft.paths.size === 1 ? base(result.paths[0]) : 'Archive';
    $('format').value = 'zip';
    panes();
    drawDraft();
    nodi.window.focus($('archive-name'));
  });
}
$('new').onclick = $('new-more').onclick = startDraft;
$('add').onclick = () => pick('add', draft, true, ({ paths }) => { for (const p of paths) draft.paths.add(p); drawDraft(); });
$('save-in').onclick = () => pick('folder', draft, true, ({ path }) => { draft.path = path; drawDraft(); });
$('archive-name').addEventListener('input', validateDraft);
$('discard').onclick = () => { composing = false; draft = null; activate(current); };
function createArchive() {
  const attempt = draft;
  const { device, path, paths } = draft;
  run({ device, operation: 'create', input: { destination: path, name: $('archive-name').value, format: $('format').value },
    paths, retry: () => {
      if (draft === attempt && !$('create').disabled) createArchive();
      else if (!composing) startDraft();
    },
    done: name => { composing = false; draft = null; addArchive({ device, path: join(path, name) }); } });
}
$('create').onclick = createArchive;

async function start() {
  try {
    devices = await nodi.devices.list();
    nodi.devices.subscribe(list => { devices = list; });
    const files = nodi.window.params?.open;
    if (Array.isArray(files) && files.every(f => f && absolute(f.path) && devices.some(d => d.id === f.device))) {
      for (const file of files) addArchive(file);
    }
  } catch (error) {
    const notice = nodi.notices.show({ kind: 'error', text: message(error.code),
      actions: [{ label: 'Try again', run() { notice.close(); start(); } }] });
  }
}
await nodi.ready();
await start();
