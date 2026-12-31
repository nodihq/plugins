import { ErrorCode } from '/sdk/nodi.js';
import { $, nodi, encode, nameOf, join, read, readDrop, fileBytes, write, question, report } from './files.js';
import { destination } from './destination.js';
import { editor } from './monaco.js';
import { documentModel, language, view } from './model.js';

const bar = $('ui-tabs');
const tabs = [];
const sessionLimit = 256 * 1024;
let active;
let nextId = 0;
let timer;
let restoring = false;
let closing = false;
let deviceName = id => id;
let root;

function dirty(tab) {
  return !!tab.model && tab.model.getAlternativeVersionId() !== tab.clean;
}

const title = tab => tab.name ?? nameOf(tab.path);

function update(tab) {
  const label = (dirty(tab) ? '● ' : '') + title(tab);
  tab.element.textContent = label;
  tab.element.title = tab.name || deviceName(tab.device) + ' · ' + tab.path;
  if (tab !== active) return;
  $('#filename').textContent = $('#filename').title = tab.element.title;
  $('#format').textContent = tab.format || '';
  $('#download').disabled = !tab.model;
  $('#save').disabled = tab.busy || !dirty(tab);
  $('#save').textContent = tab.saving ? 'Saving…' : 'Save';
  const options = tab.device ? { device: deviceName(tab.device) } : {};
  nodi.window.setTitle(Array.from(label).slice(0, 100).join(''), options).catch(() => {});
}

function position() {
  const pos = view.getPosition();
  $('#position').textContent = pos ? 'Ln ' + pos.lineNumber + ', Col ' + pos.column : '';
}

function activate(tab, hit, focus = true) {
  if (active !== tab || view.getModel() !== (tab?.model ?? null)) {
    if (active?.model && active !== tab) active.state = view.saveViewState();
    active = tab;
    $('#editor').hidden = !tab?.model;
    $('#redrop').hidden = !tab || !!tab.model;
    $('#welcome').hidden = !!tab;
    view.setModel(tab?.model ?? null);
    if (tab?.state) view.restoreViewState(tab.state);
    bar.value = tab?.id ?? '';
    remember();
  }
  if (!tab) {
    $('#filename').textContent = $('#format').textContent = $('#position').textContent = '';
    $('#filename').title = '';
    $('#download').disabled = $('#save').disabled = true;
    nodi.window.setTitle('Editor').catch(() => {});
    return;
  }
  if (!tab.model) {
    $('#position').textContent = '';
    return update(tab);
  }
  view.layout();
  if (hit) {
    const range = tab.model.validateRange({
      startLineNumber: hit.line, endLineNumber: hit.line, startColumn: hit.column, endColumn: hit.end,
    });
    view.setSelection(range);
    view.revealRangeInCenter(range);
  }
  position();
  update(tab);
  if (focus && document.hasFocus()) nodi.window.focus(view);
}

function install(tab, { text, version }, unsaved = false) {
  const old = tab.model;
  Object.assign(tab, documentModel(title(tab), text), { version });
  tab.clean = unsaved ? null : tab.model.getAlternativeVersionId();
  if (old && active === tab) view.setModel(tab.model);
  old?.dispose();
  tab.model.onDidChangeContent(() => {
    if (dirty(tab) !== tab.marked) {
      tab.marked = dirty(tab);
      update(tab);
    }
    remember();
  });
  tab.marked = dirty(tab);
  update(tab);
  remember();
}

function add(file) {
  const element = document.createElement('ui-tab');
  element.value = String(++nextId);
  element.closable = true;
  const tab = { ...file, element, id: element.value, busy: false };
  tabs.push(tab);
  bar.append(element);
  return tab;
}

export async function openDrop(id) {
  let first, failure;
  try {
    for await (const { file } of nodi.files.dropped(id)) {
      try {
        if (!file) throw new Error();
        const text = await readDrop(file);
        const tab = tabs.find(t => !t.model && (t.expired || t.name === file.name)) || add({ name: file.name });
        tab.name = file.name;
        delete tab.expired;
        install(tab, { text, version: null }, true);
        first ??= tab;
      } catch (error) {
        failure ??= error;
      }
    }
  } catch (error) {
    if (error.code === ErrorCode.NOT_FOUND && !active) {
      activate(add({ name: 'Editor', expired: true }), null, false);
      return;
    }
    failure = error;
  }
  if (first) activate(first);
  if (failure || !first) report('Couldn’t open some files.', failure || {}, null, 'Choose readable text files.');
}

export function findTab({ device, path }) {
  return tabs.find(tab => tab.device === device && tab.path === path);
}

export async function openFile({ device, path }, hit, { draft, focus = true } = {}) {
  const file = { device, path };
  const existing = findTab(file);
  if (existing) return activate(existing, hit, focus);
  const before = document.activeElement;
  const previouslyActive = active;
  try {
    const data = draft ?? await read(file);
    let tab = findTab(file);
    if (!tab) {
      tab = add(file);
      install(tab, data, !!draft);
    }
    if (active === previouslyActive || !focus) activate(tab, hit, focus && before === document.activeElement);
  } catch (error) {
    report('Couldn’t open ' + nameOf(path) + '.', error, () => openFile(file, hit));
  }
}

function discard(tab) {
  const index = tabs.indexOf(tab);
  if (index < 0) return;
  tabs.splice(index, 1);
  tab.element.remove();
  tab.prompt?.close();
  if (active === tab) activate(tabs[index] ?? tabs.at(-1));
  tab.model?.dispose();
  remember();
}

async function reload(tab, done) {
  const previous = tab.model.getVersionId();
  tab.busy = true;
  update(tab);
  try {
    const data = await read(tab);
    if (tab.model.getVersionId() === previous) install(tab, data);
  } catch (error) {
    report('Couldn’t reload ' + nameOf(tab.path) + '.', error, () => {
      if (!tabs.includes(tab) || tab.busy || tab.prompt) return;
      if (tab.model.getVersionId() === previous) reload(tab, () => {});
      else ask(tab, 'Discard the latest edits and reload?', [
        { label: 'Reload', run: () => reload(tab, () => {}) },
      ], () => {});
    });
  } finally {
    tab.busy = false;
    update(tab);
    done(!dirty(tab));
  }
}

function ask(tab, text, choices, cancel) {
  function finish(fn) {
    return () => {
      tab.prompt = null;
      fn();
    };
  }
  tab.prompt = question(text, tab.element.title, choices.map(choice => ({
    ...choice, run: finish(choice.run),
  })), finish(cancel));
}

function conflict(tab, current, done, file) {
  const choices = [{
    label: current ? 'Overwrite' : 'Recreate', variant: 'primary',
    run: () => save(tab, done, current, file),
  }];
  if (current && tab.path) choices.push({ label: 'Reload', run: () => reload(tab, done) });
  const text = !tab.path ? 'A file with this name already exists.' :
    current ? 'This file changed on disk.' : 'This file was deleted.';
  ask(tab, text, choices, () => done(false));
}

async function save(tab, done = () => {}, expected = tab?.version, file = tab?.path ? tab : null) {
  if (!tab || tab.busy || tab.prompt || !tabs.includes(tab)) return done(false);
  if (!dirty(tab)) return done(true);
  if (!file) {
    tab.busy = true;
    update(tab);
    file = await destination(tab.name, root, findTab);
    tab.busy = false;
    update(tab);
    if (!file) return done(false);
  }
  tab.busy = tab.saving = true;
  const revision = tab.model.getAlternativeVersionId();
  update(tab);
  try {
    const result = await write(file, tab.contents(), expected);
    if ('conflict' in result) return conflict(tab, result.conflict, done, file);
    if (!tab.path) {
      Object.assign(tab, file);
      delete tab.name;
      editor.setModelLanguage(tab.model, language(tab.path));
    }
    tab.version = result.saved;
    tab.clean = revision;
    tab.marked = dirty(tab);
    remember();
  } catch (error) {
    report('Couldn’t save ' + title(tab) + '.', error, () => save(tab));
  } finally {
    tab.busy = tab.saving = false;
    update(tab);
  }
  done(!dirty(tab));
}

function closeTab(tab, done = () => {}) {
  if (!tab || tab.busy || tab.prompt) return done(false);
  const close = () => { discard(tab); done(true); };
  if (!dirty(tab)) return close();
  activate(tab, null, false);
  ask(tab, 'Save changes to ' + title(tab) + '?', [
    { label: 'Save', variant: 'primary', run: () => save(tab, saved => saved ? close() : done(false)) },
    { label: 'Don’t save', run: close },
  ], () => done(false));
}

function nextClose() {
  const tab = tabs.find(dirty);
  if (!tab) {
    nodi.window.remove().catch(() => { closing = false; });
    return;
  }
  closeTab(tab, proceed => {
    if (proceed) nextClose();
    else closing = false;
  });
}

export function busyBelow(device, path) {
  return tabs.some(tab => tab.device === device && (tab.busy || tab.prompt) &&
    (tab.path === path || tab.path.startsWith(join(path, ''))));
}

export function renamed(device, path, to) {
  for (const tab of tabs) {
    if (tab.device !== device || (tab.path !== path && !tab.path.startsWith(join(path, '')))) continue;
    tab.path = to + tab.path.slice(path.length);
    editor.setModelLanguage(tab.model, language(tab.path));
    update(tab);
  }
  remember();
}

export function removed(file) {
  const tab = findTab(file);
  if (!tab) return;
  if (dirty(tab)) update(tab);
  else discard(tab);
}

// Only the browser's per-window session receives draft text. Reserve room
// for every path first and prioritize the active draft.
export function remember(folder) {
  if (folder) root = folder;
  clearTimeout(timer);
  if (!restoring) timer = setTimeout(storeSession, 180);
}

function storeSession() {
  if (restoring) return;
  const state = { root: root ?? null, active: tabs.indexOf(active),
    tabs: tabs.map(({ device, path, name, expired }) => path ? { device, path } : { dropped: expired ? '' : name }) };
  let room = sessionLimit - encode(JSON.stringify(state)).length;
  for (const tab of new Set([active, ...tabs])) {
    if (!tab?.path || !dirty(tab) || tab.model.getValueLength() > room) continue;
    const draft = { version: tab.version, text: tab.contents() };
    const cost = encode(JSON.stringify({ draft })).length;
    if (cost > room || !draft.text.isWellFormed()) continue;
    state.tabs[tabs.indexOf(tab)].draft = draft;
    room -= cost;
  }
  nodi.window.setSession(state).catch(() => {});
}

export async function restore(files, index, getName) {
  deviceName = getName;
  restoring = true;
  let selected;
  for (const file of files) {
    if (typeof file.dropped === 'string') {
      const tab = add({ name: file.dropped || 'Editor', expired: !file.dropped });
      update(tab);
      if (files[index] === file) selected = tab;
      continue;
    }
    const { draft } = file;
    const valid = typeof draft?.text === 'string' && !draft.text.includes('\0') &&
      Number.isSafeInteger(draft.version?.size) && Number.isSafeInteger(draft.version?.time);
    await openFile(file, null, { draft: valid ? draft : null, focus: false });
  }
  restoring = false;
  if (files[index]?.path) selected = findTab(files[index]);
  if (tabs.length) activate(selected || active || tabs[0], null, false);
  remember();
}

view.onDidChangeCursorPosition(position);
bar.addEventListener('change', () => activate(tabs.find(tab => tab.id === bar.value), null, false));
bar.addEventListener('close', event => closeTab(tabs.find(tab => tab.id === event.detail.value)));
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

$('#download').onclick = () => {
  if (!active?.model) return;
  if (!dirty(active) && active.path) {
    nodi.files.download({ device: active.device, paths: [active.path] }).catch(downloadError);
    return;
  }
  try {
    const content = new Blob([fileBytes(active.contents())]);
    nodi.files.download({ name: title(active), content }).catch(downloadError);
  } catch (error) {
    report('Cannot download.', error);
  }
};
$('#save').addEventListener('click', () => save(active));
document.addEventListener('keydown', event => {
  if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') {
    event.preventDefault();
    if (!event.repeat) save(active);
  }
}, true);
nodi.window.onClose(() => {
  if (tabs.some(tab => tab.busy || tab.prompt)) return false;
  if (!tabs.some(dirty)) return true;
  if (!closing) {
    closing = true;
    nextClose();
  }
  return false;
});
window.addEventListener('pagehide', storeSession);
