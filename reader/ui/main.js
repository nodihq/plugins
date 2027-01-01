import { connect, ErrorCode } from '/sdk/nodi.js';
import { fileName, historyStore, isPDF, message, ReaderError, same, source, validFile } from './files.js';
import { element, empty, library } from './library.js';
import { sidebar } from './sidebar.js';
import { clamp } from './reading.js';

const nodi = await connect();
const $ = id => document.getElementById(id);
const view = $('view');
const tabs = $('tabs');
const pages = new Map();
const history = historyStore(nodi, () => home.refresh());
const home = library(nodi, history, choose);
const side = sidebar(nodi, navigate);
const narrow = matchMedia('(max-width: 639px)');
let active;
let serial = 0;
let frame;
let saveTimer;
let resizeTimer;

function create(ref) {
  const tab = element('ui-tab');
  tab.value = String(++serial);
  tab.closable = true;
  tabs.append(tab);
  const page = {
    tab, ref,
    settings: { zoom: 'width', rotation: 0, size: 19, leading: 1.6 },
  };
  pages.set(tab.value, page);
  label(page);
  return page;
}

function label({ tab, ref }) {
  tab.textContent = ref ? ref.name || fileName(ref.path) : 'Open';
  tab.title = ref?.name || ref?.path || 'Open a document';
}

function choose(ref) {
  if (!validFile(ref)) return;
  const opened = [...pages.values()].find(page => page.ref && same(page.ref, ref));
  if (opened) {
    const blank = active;
    select(opened);
    close(blank);
    return;
  }
  active.ref = { device: ref.device, path: ref.path };
  label(active);
  select(active);
}

function close(page) {
  const next = page.tab.nextElementSibling || page.tab.previousElementSibling;
  pages.delete(page.tab.value);
  page.tab.remove();
  if (page.ref?.name) saveDrops();
  if (active === page) select(next ? pages.get(next.value) : create());
  page.session?.abort();
  page.book = null;
}

tabs.addEventListener('add', () => select(create()));
tabs.addEventListener('change', () => select(pages.get(tabs.value)));
tabs.addEventListener('close', event => close(pages.get(event.detail.value)));

function save() {
  clearTimeout(saveTimer);
  saveTimer = null;
  if (!active?.shown) return;
  active.position = { index: active.index, ...active.book.location() };
  if (active.ref.path) history.remember(active.ref, active.position);
}

function rememberSoon() {
  if (!active?.shown) return;
  clearTimeout(saveTimer);
  saveTimer = setTimeout(save, 2500);
}
view.addEventListener('scroll', rememberSoon);
nodi.window.subscribe(visible => { if (!visible && saveTimer) save(); });
window.addEventListener('pagehide', () => { if (saveTimer) save(); });

function clearFrame() {
  clearTimeout(resizeTimer);
  clearTimeout(saveTimer);
  saveTimer = null;
  frame?.abort();
  CSS.highlights.delete('found');
  view.replaceChildren();
  if (active) active.shown = false;
}

function screen(id) {
  for (const part of ['home', 'reader', 'state']) $(part).hidden = part !== id;
}

function unlock(incorrect, signal) {
  return new Promise(resolve => {
    const dialog = $('unlock');
    let result = null;
    const cancel = () => {
      if (dialog.open) dialog.close();
      resolve(null);
    };
    function show() {
      if (signal.aborted) return;
      if (!nodi.window.selected) {
        const prompt = element('ui-button', 'Unlock PDF');
        prompt.onclick = show;
        $('state').replaceChildren(prompt);
        return;
      }
      $('secret-field').setAttribute('error', incorrect ? 'Incorrect password.' : '');
      $('secret').value = '';
      $('unlock-form').onsubmit = event => {
        event.preventDefault();
        result = $('secret').value;
        dialog.close();
      };
      $('dismiss').onclick = () => dialog.close();
      dialog.addEventListener('close', () => {
        signal.removeEventListener('abort', cancel);
        $('secret').value = '';
        $('unlock-form').onsubmit = null;
        resolve(result);
        result = null;
      }, { once: true });
      dialog.showModal();
    }
    signal.addEventListener('abort', cancel, { once: true });
    show();
  });
}

function fail(page, error) {
  if (page === active) {
    clearFrame();
    side.reset();
    screen('state');
    $('state').replaceChildren(empty(message(error), error?.code === ReaderError.DRM ? null : () => select(page),
      [ErrorCode.DENIED, ErrorCode.CANCELED].includes(error?.code) ? 'Admin login' : 'Try again'));
  }
  page.session?.abort();
  page.book = null;
}

async function select(page, prompt = true) {
  if (saveTimer) save();
  clearFrame();
  side.reset();
  home.leave();
  if (!active?.book) active?.session?.abort();
  active = page;
  tabs.value = page.tab.value;
  $('settings').hidden = true;
  const { ref } = page;
  $('download').hidden = !ref?.path;
  const title = ref ? (ref.name || fileName(ref.path)).slice(0, 200).toWellFormed() : 'Reader';
  nodi.window.setTitle(title).catch(() => {});
  if (!ref) {
    screen('home');
    home.show();
    return;
  }
  if (ref.name && !ref.local) {
    screen('state');
    $('state').replaceChildren(empty('Drop the file here again'));
    return;
  }
  const pdf = isPDF(ref.name || ref.path);
  if (!page.book) {
    screen('state');
    $('state').replaceChildren(empty('Opening…'));
    page.session = new AbortController();
    const { signal } = page.session;
    const reject = error => { if (!signal.aborted) fail(page, error); };
    try {
      const [file, module] = await Promise.all([
        source(nodi, ref, signal, prompt), pdf ? import('./pdf.js') : import('./epub.js'),
      ]);
      signal.throwIfAborted();
      const book = await module.open(file, {
        view, fail: reject, unlock: incorrect => unlock(incorrect, signal),
        navigate: (...args) => { if (active === page && !signal.aborted) navigate(...args); },
      });
      signal.throwIfAborted();
      page.book = book;
    } catch (error) {
      reject(error);
      return;
    }
  }
  const saved = page.position || (ref.path && history.entries.find(entry => same(entry, ref)));
  screen('reader');
  view.className = pdf ? 'pdf' : 'epub';
  $('pdf-tools').hidden = !pdf;
  $('epub-tools').hidden = pdf;
  $('page').setAttribute('aria-label', pdf ? 'Page' : 'Chapter');
  $('total').textContent = '/ ' + page.book.count;
  for (const key of ['zoom', 'size', 'leading']) $(key).value = String(page.settings[key]);
  side.reset(page.book);
  if (saved && saved.index < page.book.count) navigate(saved.index, saved);
  else navigate(0);
}

async function navigate(index, target = {}, redraw = false) {
  const page = active;
  if (!page?.book || !Number.isSafeInteger(index) || index < 0 || index >= page.book.count) return;
  if (!redraw) {
    if (narrow.matches) side.show(null);
    nodi.window.focus(view);
  }
  clearFrame();
  frame = new AbortController();
  const { signal } = frame;
  page.index = index;
  page.target = target;
  page.dimensions = view.clientWidth + '/' + view.clientHeight;
  $('page').value = String(index + 1);
  $('prev').disabled = index === 0;
  $('next').disabled = index + 1 === page.book.count;
  $('busy').hidden = false;
  try {
    const scale = await page.book.show(index, target, page.settings, signal);
    if (signal.aborted) return;
    page.scale = scale;
    page.shown = true;
    $('busy').hidden = true;
    rememberSoon();
  } catch (error) {
    if (!signal.aborted) fail(page, error);
  }
}

function redraw() {
  if (!active?.book) return;
  const target = active.shown ? { ...active.book.location(), match: active.target.match } : active.target;
  navigate(active.index, target, true);
}

$('jump').onsubmit = event => {
  event.preventDefault();
  const value = Number($('page').value);
  $('page').value = String(active.index + 1);
  if (Number.isInteger(value)) navigate(value - 1);
};
$('prev').onclick = () => navigate(active.index - 1);
$('next').onclick = () => navigate(active.index + 1);
$('rotate').onclick = () => {
  active.settings.rotation = (active.settings.rotation + 270) % 360;
  redraw();
};
$('zoom').addEventListener('change', () => {
  active.settings.zoom = $('zoom').value;
  redraw();
});
function zoom(direction) {
  const values = [...$('zoom').options].map(option => Number(option.value)).filter(Number.isFinite);
  if (direction < 0) values.reverse();
  const scale = values.find(value => direction * (value - active.scale) > 0);
  if (!scale) return;
  $('zoom').value = active.settings.zoom = String(scale);
  redraw();
}
$('larger').onclick = () => zoom(1);
$('smaller').onclick = () => zoom(-1);
$('type').onclick = () => { $('settings').hidden = !$('settings').hidden; };
for (const key of ['size', 'leading']) {
  $(key).addEventListener('input', () => {
    if (!active.shown) return;
    const target = active.book.location();
    active.settings[key] = Number($(key).value);
    view.firstElementChild.style.setProperty('--' + key, $(key).value + (key === 'size' ? 'px' : ''));
    active.book.reflow(target);
    rememberSoon();
  });
}

new ResizeObserver(() => {
  if (!active?.book || !view.clientWidth || !view.clientHeight || !isPDF(active.ref.name || active.ref.path)) return;
  if (active.dimensions === view.clientWidth + '/' + view.clientHeight) return;
  if (!['width', 'page'].includes(active.settings.zoom)) return;
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(redraw, 140);
}).observe(view);

function move(direction, distance) {
  const next = clamp(view.scrollTop + direction * distance, view.scrollHeight - view.clientHeight);
  if (Math.abs(view.scrollTop - next) > 1) view.scrollTop = next;
  else navigate(active.index + direction, { bottom: direction < 0 });
}
document.addEventListener('keydown', event => {
  if (!active?.book || event.defaultPrevented || event.altKey || event.isComposing) return;
  const { key } = event;
  if (event.ctrlKey || event.metaKey) {
    if (key.toLowerCase() === 'f') {
      event.preventDefault();
      side.show('search');
    }
    return;
  }
  if (key === 'Escape') {
    side.show(null);
    $('settings').hidden = true;
    nodi.window.focus(view);
    return;
  }
  if (event.target.closest('ui-input, ui-select, ui-slider, ui-tree, ui-tabs, aside')) return;
  if (key === ' ' && event.target.closest('ui-button')) return;
  const step = view.clientHeight * .9;
  switch (key) {
    case 'ArrowLeft': navigate(active.index - 1); break;
    case 'ArrowRight': navigate(active.index + 1); break;
    case 'ArrowUp': move(-1, 50); break;
    case 'ArrowDown': move(1, 50); break;
    case 'PageUp': move(-1, step); break;
    case 'PageDown': move(1, step); break;
    case ' ': move(event.shiftKey ? -1 : 1, step); break;
    case 'Home': navigate(0); break;
    case 'End': navigate(active.book.count - 1, { bottom: true }); break;
    default: return;
  }
  event.preventDefault();
});
view.addEventListener('contextmenu', async event => {
  event.preventDefault();
  const text = window.getSelection().toString();
  if (!text) return;
  const result = await nodi.menu.openText({ x: event.clientX, y: event.clientY, text, editable: false })
    .catch(() => null);
  if (result?.action === 'selectAll') {
    const root = view.firstElementChild?.shadowRoot?.querySelector('article') || view.querySelector('.textLayer');
    if (root) window.getSelection().selectAllChildren(root);
  }
});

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

$('download').onclick = () => {
  const { device, path } = active.ref;
  nodi.files.download({ device, paths: [path] }).catch(downloadError);
};

function saveDrops() {
  const dropped = [...pages.values()].filter(page => !page.ref?.expired).map(page => page.ref?.name).filter(Boolean);
  nodi.window.setSession({ dropped }).catch(() => {});
}

async function openDrop(id) {
  let first, skipped = false;
  try {
    for await (const { file } of nodi.files.dropped(id)) {
      if (!file || !/^.+\.(pdf|epub)$/is.test(file.name)) {
        skipped = true;
        continue;
      }
      const page = [...pages.values()].find(p => p.ref?.name === file.name && !p.ref.local)
        || (!first && active && (!active.ref || active.ref.expired) ? active : create());
      page.ref = { name: file.name, local: file };
      label(page);
      first ??= page;
    }
  } catch (error) {
    if (error.code === ErrorCode.NOT_FOUND) return select(create({ name: 'Reader', expired: true }));
    skipped = true;
  }
  if (first) {
    saveDrops();
    select(first);
  } else if (!active) select(create());
  if (skipped || !first) nodi.notices.show({ kind: 'error', text: 'Couldn’t open some documents.' });
}

nodi.drag.target(document.body, {
  accepts: ['browser-files'],
  onOver: () => ({ copy: 'Open documents' }),
  onDrop: ({ value }) => openDrop(value.files),
});

$('state').replaceChildren(empty('Opening…'));
await nodi.ready();
await Promise.all([home.load(), history.load().catch(() => {})]);
const requests = nodi.window.params?.open;
if (Array.isArray(requests)) {
  for (const item of requests) {
    if (validFile(item) && home.has(item.device)) create({ device: item.device, path: item.path });
  }
}
const saved = await nodi.window.getSession().catch(() => null);
if (saved?.dropped) {
  for (const name of saved.dropped) create({ name });
}
if (requests?.[0]?.dropped && !saved) await openDrop(requests[0].dropped);
else select([...pages.values()].find(p => p.ref?.name) || pages.values().next().value || create(), false);
