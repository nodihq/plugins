import {nodi, ErrorCode, $, el, options, call, describe, notice, input, modal, fileDialog} from './controls.js';
import {blank, uid, inspect, wire, publicRequest, validRequest, methods, readQuery, sensitive} from './model.js';
import {drawTree, bindTree, drawHistory, loadLibrary, saveRequest, groupDialog,
  editEnvironment, environments, entries, requests} from './library.js';
import {parseCurl, asCurl} from './curl.js';
import {editor} from './editor.js';
import {run, dispose, cancel, response} from './response.js';

const tabs = [];
const narrow = matchMedia('(max-width: 720px)');
const encoder = new TextEncoder();
let current, devices = [], device = '', envId = '';
let ready = false;
const env = () => environments.get(envId);
const selectedDevice = () => devices.find(d => d.id === device);

function makeTab(request = blank(), dirty = false, section = 'params') {
  return {id: uid(), request, dirty, section, present: {}, job: null};
}

function snapshot() {
  return {device, envId, index: tabs.indexOf(current), tabs: tabs.map(tab => {
    const request = publicRequest(tab.request);
    request.auth.user = '';
    // URL userinfo must not be retained even during editing.
    request.url = request.url.replace(/^(https?:\/\/)[^/?#]*@/i, '$1');
    return {request, dirty: tab.dirty, section: tab.section};
  })};
}

// Coalesce edits while the panel is saving. Use compressed drafts when
// several otherwise valid requests exceed the window session budget.
let saving = false, pending = false, warned = false;
async function session() {
  if (!ready) return;
  pending = true;
  if (saving) return;
  saving = true;
  while (pending) {
    pending = false;
    try {
      let value = snapshot();
      const bytes = encoder.encode(JSON.stringify(value));
      if (bytes.length > 256 * 1024) {
        const stream = new Blob([bytes]).stream().pipeThrough(new CompressionStream('gzip'));
        const compressed = new Uint8Array(await new Response(stream).arrayBuffer());
        let binary = '';
        for (let i = 0; i < compressed.length; i += 16384) binary += String.fromCharCode(...compressed.subarray(i, i + 16384));
        value = {gzip: btoa(binary)};
      }
      await nodi.window.setSession(value);
      warned = false;
    } catch {
      if (!warned) notice('These tabs could not be kept for reload. The session limit is 256 KB.', 'error');
      warned = true;
    }
  }
  saving = false;
}

async function restore() {
  let saved = await nodi.window.getSession();
  if (saved?.gzip && typeof saved.gzip === 'string') {
    const compressed = Uint8Array.from(atob(saved.gzip), c => c.charCodeAt(0));
    saved = await new Response(new Blob([compressed]).stream().pipeThrough(new DecompressionStream('gzip'))).json();
  }
  if (!Array.isArray(saved?.tabs)) return;
  for (const item of saved.tabs) {
    if (!validRequest(item?.request)) continue;
    const r = publicRequest(item.request);
    if (r.auth.type === 'basic') r.auth.user = requests.get(r.id)?.auth.user ?? '';
    readQuery(r);
    const section = ['params', 'headers', 'body', 'auth', 'options'].includes(item.section) ? item.section : 'params';
    tabs.push(makeTab(r, item.dirty === true, section));
  }
  current = tabs[saved.index] ?? tabs[0];
  envId = environments.has(saved.envId) ? saved.envId : '';
  if (typeof saved.device === 'string') device = saved.device;
}

function status() {
  const r = current.request;
  const info = inspect(r, env(), current.present);
  if (r.dropped && !current.file) info.error = 'Drop the file here again';
  $('preview').textContent = info.url;
  $('issue').textContent = info.error;
  $('insecure').hidden = !r.insecure;
  const pending = current.job?.pending;
  $('send').textContent = pending ? 'Cancel' : 'Send';
  $('send').title = pending ? 'Cancel request' : 'Send (Ctrl+Enter)';
  $('send').variant = pending ? 'danger' : 'primary';
  $('send').disabled = !pending && (!device || !r.url.trim() || !!info.error);
  const tab = [...$('tabs').children].find(t => t.value === current.id);
  if (tab) {
    tab.textContent = (current.dirty ? '• ' : '') + (r.name || r.url || 'New request');
    tab.title = r.url;
  }
  return info;
}

function changed() {
  current.dirty = true;
  status();
  session();
}

function showEditor() { editor(current, changed, devices, device); }
function showResponse() {
  status();
  response($('response'), current.job, job => {
    fileDialog(devices, job.device, async (destination, path, replace) => {
      try {
        const result = await call(job.device, 'save', {id: job.id, device: destination, path, replace}, {timeout: 86400000});
        if (result.error) throw {code: result.error, destination: true};
        notice('Response saved.');
      } catch (error) {
        if (error.code === ErrorCode.FAILED) throw Error('Could not save. Check permissions and whether the file exists.');
        throw error;
      }
    }, true);
  });
}

let presenceRevision = 0, presenceNotice;
async function presence(prompt = true) {
  const revision = ++presenceRevision;
  presenceNotice?.close();
  current.present = {};
  const r = current.request;
  const scopes = [];
  if (r.auth.local || r.headers.some(h => h.local)) scopes.push('req.' + r.id);
  if (env()?.vars.some(v => v.secret)) scopes.push('env.' + envId);
  if (!device || !scopes.length) return;
  try {
    const results = await Promise.all(scopes.map(scope => call(device, 'presence', {scope}, {prompt})));
    if (revision !== presenceRevision) return;
    scopes.forEach((scope, i) => { current.present[scope.split('.')[0]] = results[i].fields; });
    status();
    if (!$('editor').matches(':focus-within') && ['auth', 'headers'].includes(current.section)) showEditor();
  } catch (e) {
    if (revision === presenceRevision) {
      const label = [ErrorCode.DENIED, ErrorCode.CANCELED].includes(e.code) ? 'Admin login' : 'Try again';
      presenceNotice = notice(describe(e), 'error', presence, label);
    }
  }
}

function selectTab(tab) {
  current = tab;
  const r = tab.request;
  $('tabs').replaceChildren(...tabs.map(t => el('ui-tab', {value: t.id, closable: true, title: t.request.url},
    (t.dirty ? '• ' : '') + (t.request.name || t.request.url || 'New request'))));
  $('tabs').value = tab.id;
  $('sections').value = tab.section;
  $('method').value = methods.includes(r.method) ? r.method : 'custom';
  $('custom').hidden = methods.includes(r.method);
  $('custom').value = r.method;
  $('url').value = r.url;
  presence(ready);
  showEditor();
  showResponse();
  session();
}

function open(request, dirty) {
  if (request) readQuery(request);
  const tab = makeTab(request, dirty, request?.dropped ? 'body' : 'params');
  tabs.push(tab);
  if (narrow.matches) $('layout').classList.add('closed');
  selectTab(tab);
}

function history(prompt = true) {
  return drawHistory(device, item => {
    const r = {...blank(), method: item.method, url: item.url};
    if (item.dropped) Object.assign(r, {mode: 'file', dropped: item.dropped});
    readQuery(r);
    open(r);
  }, prompt);
}

function refresh(prompt = false) {
  drawTree();
  if (!environments.has(envId)) envId = '';
  options($('environment'), [['', 'No environment'], ...entries(environments)], envId);
  if (current) {
    presence(prompt);
    status();
    session();
  }
}
function editEnv(create) {
  editEnvironment(create ? null : env(), device, current.present.env, id => {
    envId = id;
    refresh();
  });
}

function switchDevice(id, prompt = true) {
  if (id === device) return;
  device = id;
  for (const t of tabs) {
    const r = t.request;
    r.auth.value = '';
    for (const h of r.headers) if (sensitive(h.name)) h.value = '';
    t.present = {};
  }
  if (current && ready) {
    notice('Secrets and credentials stay on each device. Enter any missing values here.');
    presence(prompt);
    showEditor();
    status();
    history(prompt);
    session();
  }
}

function updateDevices(list) {
  devices = list;
  if (!selectedDevice()) switchDevice(devices.find(d => d.self)?.id ?? devices[0]?.id ?? '', false);
  options($('device'), devices.map(d => [d.id, d.name + (d.self ? ' (This device)' : d.online ? '' : ' (Offline)')]), device);
  if (current && ready) status();
}

function send() {
  const tab = current;
  if (tab.job?.pending) return;
  const info = status();
  if ($('send').disabled || !selectedDevice()) return;
  const d = selectedDevice();
  if (d && !d.self && !d.online) { notice('The sending device is offline.', 'error'); return; }
  const request = wire(tab.request, env());
  if (tab.file) request.dropped = {name: tab.file.name, size: tab.file.size};
  if (encoder.encode(JSON.stringify(request)).length > 1024 * 1024) {
    notice('Request exceeds 1 MB. Choose a file for a large body.', 'error');
    return;
  }
  dispose(tab.job);
  const job = tab.job = {device, address: info.url, pending: true, abort: new AbortController(), size: 0};
  run(job, request, tab.file, () => {
    if (current === tab && tab.job === job) showResponse();
  }, () => { if (device === job.device) history(false); });
  showResponse();
}

let question;
function discard(text, action) {
  question?.close();
  question = nodi.notices.show({kind: 'question', text, actions: [
    {label: 'Cancel', run: () => question.close()},
    {label: 'Discard', variant: 'danger', run: () => { question.close(); action(); }},
  ]});
}
function closeTab(tab) {
  const i = tabs.indexOf(tab);
  if (i < 0) return;
  dispose(tab.job);
  tabs.splice(i, 1);
  if (!tabs.length) tabs.push(makeTab());
  selectTab(current === tab ? tabs[Math.min(i, tabs.length - 1)] : current);
}

function copyCurl() {
  const area = el('ui-textarea', {readonly: true, 'aria-label': 'curl command', spellcheck: 'false'});
  area.value = asCurl(current.request, env());
  modal('Copy as curl', [area], 'Copy', () => {
    nodi.window.focus(area);
    area.select();
    if (!document.execCommand('copy')) throw Error('Use the copy shortcut to copy the selected command.');
    notice('Copied.');
  });
}

function importCurl() {
  const area = input('Paste a curl command', '', () => {}, 'area');
  modal('Import curl', [area], 'Import', () => {
    const {request, unknown} = parseCurl(area.value);
    open(request, true);
    if (unknown.length) notice('Ignored options: ' + unknown.join(', '), 'error');
  });
}

async function dropBody(id) {
  const tab = current;
  let first, skipped = false;
  try {
    for await (const {file} of nodi.files.dropped(id)) {
      if (!file) { skipped = true; continue; }
      if (first) { skipped = true; break; }
      first = file;
    }
  } catch (error) {
    if (error.code === ErrorCode.NOT_FOUND) {
      $('issue').textContent = 'Drop the file here again';
      return;
    }
    skipped = true;
  }
  if (!first) return notice('Could not read the dropped file.', 'error');
  if (skipped) notice('Using the first readable file.', 'error');
  tab.file = first;
  Object.assign(tab.request, {mode: 'file', body: '', dropped: first.name});
  tab.dirty = true;
  tab.section = 'body';
  if (current === tab) {
    $('sections').value = 'body';
    showEditor();
    status();
  }
  session();
}

function bind() {
  nodi.drag.target($('request'), {
    accepts: ['browser-files'],
    onOver: () => ({copy: 'Use as request body'}),
    onDrop: ({value}) => dropBody(value.files),
  });
  $('sidebar').onclick = () => $('layout').classList.toggle('closed');
  narrow.addEventListener('change', () => $('layout').classList.toggle('closed', narrow.matches));
  $('layout').classList.toggle('closed', narrow.matches);
  $('layout').querySelector('main').addEventListener('pointerdown', () => {
    if (narrow.matches) $('layout').classList.add('closed');
  });
  $('device').addEventListener('change', () => switchDevice($('device').value));
  $('environment').addEventListener('change', () => { envId = $('environment').value; refresh(true); });
  $('variables').onclick = () => editEnv(false);
  $('more').addEventListener('click', event => {
    switch (event.target.closest('ui-menu-item')?.value) {
      case 'copy': copyCurl(); break;
      case 'import': importCurl(); break;
      case 'group': groupDialog(null, refresh); break;
      case 'env': editEnv(true); break;
    }
  });
  $('save').onclick = () => saveRequest(current, device, () => { refresh(); selectTab(current); });
  $('library').addEventListener('change', () => { drawTree(); history(); });
  bindTree(open, () => device, refresh);
  $('tabs').addEventListener('add', () => open());
  $('tabs').addEventListener('change', () => {
    const tab = tabs.find(t => t.id === $('tabs').value);
    if (tab) selectTab(tab);
  });
  $('tabs').addEventListener('close', ({detail}) => {
    const tab = tabs.find(t => t.id === detail.value);
    if (!tab) return;
    if (tab.dirty) discard('Discard changes to ' + (tab.request.name || 'this request') + '?', () => closeTab(tab));
    else closeTab(tab);
  });
  $('sections').addEventListener('change', () => {
    current.section = $('sections').value;
    showEditor();
    session();
  });
  options($('method'), [...methods.map(m => [m, m]), ['custom', 'Custom…']], 'GET');
  $('method').addEventListener('change', () => {
    const custom = $('method').value === 'custom';
    $('custom').hidden = !custom;
    current.request.method = custom ? '' : $('method').value;
    if (custom) {
      $('custom').value = '';
      nodi.window.focus($('custom'));
    }
    changed();
  });
  $('custom').addEventListener('input', () => { current.request.method = $('custom').value; changed(); });
  $('url').addEventListener('input', () => {
    current.request.url = $('url').value;
    readQuery(current.request);
    if (current.section === 'params') showEditor();
    changed();
  });
  $('send').onclick = event => {
    if (!event.isTrusted) return;
    if (current.job?.pending) { cancel(current.job); showResponse(); }
    else send();
  };
  document.addEventListener('keydown', event => {
    if (event.isTrusted && !event.repeat && !event.isComposing && event.ctrlKey && event.key === 'Enter' && !$('dialog').open) {
      event.preventDefault();
      send();
    }
  });
  nodi.window.onClose(() => {
    if (!tabs.some(t => t.dirty)) return true;
    discard('Discard all unsaved request changes?', () => nodi.window.remove());
    return false;
  });
  window.addEventListener('pagehide', () => tabs.forEach(t => dispose(t.job)));
  nodi.devices.subscribe(updateDevices);
}

async function loadDevices() {
  try { updateDevices(await nodi.devices.list()); }
  catch (error) { updateDevices([]); notice(describe(error), 'error', loadDevices); }
}

async function start() {
  await loadLibrary(refresh).catch(e => notice(describe(e), 'error'));
  await restore().catch(() => notice('Could not restore the previous tabs.', 'error'));
  await loadDevices();
  if (!tabs.length) tabs.push(makeTab());
  bind();
  selectTab(current || tabs[0]);
  ready = true;
  await nodi.ready();
}
start();
