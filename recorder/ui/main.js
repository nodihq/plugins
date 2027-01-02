import { $, ErrorCode, nodi, call, open, connectionErrors, deviceOption, describe, element, report, time } from './common.js';
import { chooseFolder, folders, libraryDevices, selected, changed, refresh } from './library.js';
import { BrowserInput, monitor, peak, receive } from './audio.js';

const source = $('source'), output = $('output');
const toggle = $('start');
const port = nodi.ports.output('source', { element: source });
const bars = Array.from({ length: 40 }, () => element('i'));
$('level').append(...bars);
const endpoints = new Map(), watchers = new Map(), recordings = new Map(), sessions = new Map();
const errors = new Set();
const disconnects = new Map();
const ended = new Set();
let devices = [], self, mic, local, pending = false, lastPort, meterTimer, clock;
const isBrowser = picker => picker.value[0] === 'browser';
const isFile = () => output.value[0] === 'file';
const from = () => isBrowser(source) ? self : source.value[0];
const input = () => isBrowser(source) ? mic?.id : source.value[1];
const online = id => devices.some(d => d.id === id && d.online);
const name = id => devices.find(d => d.id === id)?.name || 'Device';
const all = map => [...map.values()].flat();
const uses = (device, key) => device === from() && key === input();
const currentRecording = () => all(recordings).find(r => uses(r.device, r.input));
const currentLocal = () => local && uses(local.device, local.input) ? local : null;
const currentSession = () => (sessions.get(output.value[0]) || []).find(s =>
  s.output === output.value[1] && uses(s.source.device, s.source.input));
const matching = () => isFile() ? currentRecording() : isBrowser(output) ? currentLocal() : currentSession();
const sourceActive = () => currentRecording() || currentLocal() ||
  all(sessions).some(s => uses(s.source.device, s.source.input));

function options(picker) {
  const choices = [{ value: 'browser', label: 'This browser', icon: 'app-window' }];
  if (picker === output) choices.unshift({ value: 'file', label: 'File', icon: 'file' });
  for (const d of [...devices].sort((a, b) => Number(b.self) - Number(a.self))) {
    const detail = !d.online ? 'Offline' : '';
    choices.push({ value: d.id, label: deviceOption(d), icon: 'monitor',
      ...(detail ? { disabled: true, detail } : { expandable: true }) });
  }
  return choices;
}
function children(picker, data) {
  const list = picker === source ? data.inputs : data.outputs;
  return list.map(d => ({
    value: d.id, label: d.kind === 'system' ? 'System audio' : d.name,
    ...(d.kind === 'system' ? { detail: d.name } : d.default ? { detail: 'Default' } : {})
  }));
}
// The endpoint name is kept because a restored choice has no loaded list.
function endpointName(picker) {
  const [id, endpoint] = picker.value;
  const data = endpoints.get(id);
  return data && children(picker, data).find(d => d.value === endpoint)?.label || picker.endpointName;
}
function label(picker, device = name(picker.value[0])) {
  if (isBrowser(picker)) return 'This browser';
  if (picker === output && isFile()) return 'File';
  return [device, endpointName(picker)].filter(Boolean).join(' · ');
}
function fallback(picker) {
  const device = devices.find(d => d.id === picker.value[0]);
  picker.fallbackLabel = label(picker, device && deviceOption(device));
}
function publish() {
  const id = from(), key = input();
  const available = online(id) && key && (isBrowser(source) ? mic?.offer :
    !endpoints.has(id) || endpoints.get(id).inputs.some(d => d.id === key));
  const title = isBrowser(source) ? (devices.find(d => d.id === id)?.name || 'Device') + ' · Browser microphone' : label(source);
  const value = available ? { type: 'live', device: id, input: key, label: Array.from(title).slice(0, 200).join('') } : null;
  const signature = JSON.stringify(value);
  if (signature === lastPort) return;
  lastPort = signature;
  if (value) {
    port.send(value).catch(() => {});
    port.setAvailable(true).catch(() => {});
  } else port.setAvailable(false).catch(() => {});
}
for (const picker of [source, output]) {
  picker.addEventListener('expand', async ({ detail: { path, loaded } }) => {
    if (loaded) return;
    try {
      const data = await call(path[0], 'devices');
      endpoints.set(path[0], data);
      const items = children(picker, data);
      if (items.length) picker.setChildren(path, items);
      else picker.setError(path, picker === source ? 'No audio inputs.' : 'No audio outputs.');
      publish();
    } catch (e) { picker.setError(path, describe(e, devices.find(d => d.id === path[0]))); }
  });
  picker.addEventListener('change', () => {
    picker.endpointName = picker.value.length > 1 ? endpointName(picker) : '';
    if (picker === source) {
      level(0);
      libraryDevices(devices, listed, from());
    }
    chosen();
  });
}
function chosen() {
  fallback(source);
  fallback(output);
  nodi.window.setSession({ source: source.value, output: output.value,
    sourceEndpoint: source.endpointName, outputEndpoint: output.endpointName }).catch(() => {});
  render();
}
function level(value) {
  const lit = value ? Math.min(40, Math.max(0, Math.ceil(40 + 16 * Math.log10(value)))) : 0;
  bars.forEach((bar, i) => bar.classList.toggle('on', i < lit));
  $('level').setAttribute('aria-valuenow', Math.round(lit * 2.5));
  clearTimeout(meterTimer);
  if (lit) meterTimer = setTimeout(() => level(0), 320);
}
function stopLocal() {
  const old = local;
  local = null;
  old?.connection?.close();
  old?.player.close();
  level(0);
}
function releaseMic() {
  if (!mic || pending || local?.browser) return;
  if (all(recordings).some(r => r.input === mic.id) ||
      all(sessions).some(s => s.source.input === mic.id && s.source.device === self)) return;
  mic.close();
  mic = null;
}
function ensureMic() {
  if (mic) return mic;
  const current = new BrowserInput(self, (pcm, format) => {
    if (isBrowser(source)) level(peak(pcm));
    if (local?.browser) local.player.push(pcm, format);
  }, error => {
    if (mic !== current) return;
    mic = null;
    if (local?.browser) stopLocal();
    report(error);
    render();
  }, error => {
    if (mic !== current) return;
    if (error && !local?.browser) {
      current.close();
      mic = null;
    }
    publish();
    if (error) report(error);
  });
  mic = current;
  return current;
}
function showOnce(id, text) {
  if (!text || errors.has(id)) return;
  errors.add(id);
  report(new Error(text));
}

function storage() {
  const folder = folders.get(from());
  $('storage').hidden = !isFile() || !folder;
  $('path').textContent = $('path').title = folder || '';
}
function render() {
  releaseMic();
  publish();
  storage();
  const active = matching();
  const rec = isFile() && active;
  source.disabled = output.disabled = toggle.disabled = pending;
  $('deck').classList.toggle('recording', !!rec);
  toggle.textContent = active ? 'Stop' : 'Start';
  toggle.setAttribute('variant', active ? 'danger' : 'primary');
  $('elapsed').hidden = !isFile();
  $('state').textContent = pending ? 'Connecting…' : rec ? 'Recording' : active ? 'Listening' : 'Ready';
  const running = $('running');
  running.replaceChildren();
  const timers = [];
  function add(text, item, recording) {
    const row = element('div');
    const title = element('span', text);
    title.title = text;
    row.append(title);
    if (recording) {
      const elapsed = element('time');
      row.append(elapsed);
      timers.push([elapsed, recording]);
    }
    const button = element('ui-button', 'Stop');
    button.setAttribute('size', 'small');
    button.addEventListener('click', () => stop(item));
    row.append(button);
    running.append(row);
  }
  const items = [...all(recordings), ...all(sessions)];
  if (local && !pending) items.push(local);
  // The large button already stops the only one.
  if (items.some(item => item !== active)) {
    for (const r of all(recordings)) add('Recording · ' + name(r.device) + ' · ' + r.label, r, r);
    for (const s of all(sessions)) add('Listening · ' + name(s.source.device) + ' → ' + name(s.device), s);
    if (items.includes(local)) {
      add('Listening · ' + (local.browser ? 'This browser' : name(local.device)) + ' → This browser', local);
    }
  }
  if (rec) timers.push([$('elapsed'), rec]);
  else $('elapsed').textContent = '00:00';
  clearInterval(clock);
  const update = () => {
    for (const [node, r] of timers) node.textContent = time((performance.now() - r.start) / 1000);
  };
  update();
  if (timers.length) clock = setInterval(update, 250);
  if (!sourceActive()) level(0);
}
function stop(item) {
  if (item === local) {
    stopLocal();
    render();
  } else if (item.source) stopLive(item);
  else finish(item);
}

function finish(r) {
  call(r.device, 'finish', { id: r.id }).then(() => {
    recordings.set(r.device, (recordings.get(r.device) || []).filter(other => other.id !== r.id));
    changed(r.device);
    render();
  }).catch(error => report(error, () => finish(r)));
}
function stopLive(s) {
  call(s.device, 'control', { session: s.id, action: 'stop' }).then(() => {
    sessions.set(s.device, (sessions.get(s.device) || []).filter(other => other.id !== s.id));
    render();
  }).catch(error => report(error, () => stopLive(s)));
}

// Send the effect on the press. The temporary input is identified before the
// browser opens its permission prompt and only receives PCM after consent.
async function start() {
  if (pending) return;
  const recording = isFile(), browser = isBrowser(source), here = isBrowser(output);
  const device = from();
  const route = [source, output].map(picker => [picker, picker.value, picker.endpointName]);
  // The choices may have changed since the failed attempt.
  const retry = () => {
    if (pending) return;
    for (const [picker, value, endpoint] of route) {
      picker.value = value;
      picker.endpointName = endpoint;
    }
    chosen();
    start();
  };
  if ((!browser && !online(device)) || (!here && !recording && !online(output.value[0]))) {
    return report(new Error('The selected device is offline.'), retry);
  }
  const controller = new AbortController();
  pending = true;
  try {
    const current = browser ? ensureMic() : null;
    const key = input();
    if (here) {
      stopLocal();
      local = { player: monitor(), browser, device, input: key };
    }
    const opts = { signal: controller.signal, timeout: browser ? 300000 : 30000 };
    if (recording) {
      const task = call(device, 'record', { input: key }, opts);
      render();
      const [result] = await Promise.all([task, current?.share()]);
      const list = recordings.get(device) || [];
      if (!ended.has(result.id) && !list.some(r => r.id === result.id)) {
        recordings.set(device, [...list, { id: result.id, input: key, label: browser ? 'This browser' : endpointName(source),
          device, start: performance.now() }]);
      }
      changed(device);
    } else if (here) {
      const owner = local;
      const task = browser ? current.ready : open(device, 'capture', { input: key }, opts);
      render();
      const connection = await task;
      if (browser) {
        // Advertise to connected apps independently of the local audio path.
        if (online(self)) current.share().catch(() => publish());
      } else {
        owner.connection = connection;
        receive(connection, owner.player, value => {
          if (currentLocal() === owner) level(value);
        }).catch(error => {
          if (local !== owner) return;
          stopLocal();
          report(error, retry);
          render();
        });
      }
    } else {
      const [destination, endpoint] = output.value;
      const live = { type: 'live', device, input: key };
      if (browser && !current.offer) opts.resource = '/pending';
      const task = call(destination, 'play', { output: endpoint, source: live }, opts);
      render();
      const [result] = await Promise.all([task, current?.share()]);
      const list = sessions.get(destination) || [];
      if (!ended.has(result.session) && !list.some(s => s.id === result.session)) {
        sessions.set(destination, [...list, { id: result.session, output: endpoint, device: destination, source: live }]);
      }
    }
  } catch (error) {
    controller.abort();
    if (here) stopLocal();
    if (error.code === ErrorCode.NOT_FOUND && !browser) {
      endpoints.delete(device);
      source.options = options(source);
      port.setAvailable(false).catch(() => {});
    }
    report(error, retry);
  } finally {
    pending = false;
    render();
  }
}
toggle.addEventListener('click', () => {
  const active = matching();
  if (active) stop(active);
  else start();
});
$('changeFolder').addEventListener('click', () => chooseFolder(null, from()));
$('tabs').addEventListener('change', () => {
  $('deck').hidden = $('tabs').value !== 'record';
  $('library').hidden = !$('deck').hidden;
});

function update(device, data) {
  if (data.levels) {
    if (device === from() && sourceActive() && !isBrowser(source)) {
      level(data.levels[input()] || 0);
    }
    return;
  }
  if (data.refresh) { changed(device); return; }
  if (data.recordings) {
    const previous = recordings.get(device);
    recordings.set(device, data.recordings.map(r => ({ ...r, device, start: performance.now() - r.elapsed })));
    if (data.failure) showOnce(data.failure.id, data.failure.error);
    for (const r of previous || []) {
      if (!data.recordings.some(current => current.id === r.id)) ended.add(r.id);
    }
    if (previous) changed(device);
  } else {
    const live = data.sessions.filter(s => s.plugin === nodi.app.id && s.source.type === 'live');
    for (const s of live) {
      if (s.state === 'ended') ended.add(s.id);
      showOnce(s.id, s.error);
    }
    if (!live.length && !sessions.get(device)?.length) return;
    sessions.set(device, live.filter(s => s.state !== 'ended').map(s => ({ ...s, device })));
  }
  render();
}
function followDevice(device) {
  follow(device, 'activity');
  follow(device, 'watch');
}
function listed(device, error) {
  connection(device, error);
  storage();
}
function connection(device, error) {
  const notice = disconnects.get(device);
  if (!error) {
    notice?.close();
    disconnects.delete(device);
    if (online(device)) followDevice(device);
    return;
  }
  // Keep the handle after Dismiss until this device reconnects.
  if (notice) return;
  disconnects.set(device, nodi.notices.show({
    kind: 'error', text: error,
    actions: [{ label: 'Try again', run: () => {
      followDevice(device);
      if (selected === device) refresh();
    } }]
  }));
}
async function follow(device, operation) {
  const key = device + '/' + operation;
  if (watchers.has(key)) return;
  const controller = new AbortController();
  watchers.set(key, controller);
  let stream;
  try {
    stream = await open(device, operation, {}, { signal: controller.signal });
    controller.signal.addEventListener('abort', () => stream.close(), { once: true });
    const decoder = new TextDecoder();
    let tail = '';
    while (!controller.signal.aborted) {
      const data = await stream.read();
      if (controller.signal.aborted) return;
      if (!data) break;
      if (disconnects.has(device)) connection(device);
      tail += decoder.decode(data, { stream: true });
      const lines = tail.split('\n');
      tail = lines.pop();
      for (const line of lines) update(device, JSON.parse(line));
    }
  } catch (error) {
    if (controller.signal.aborted) return;
    // Disabling access can stop the backend before the access error arrives.
    if (!stream && error.code === ErrorCode.SYSTEM_ACCESS_OFF) return;
    if (!connectionErrors.has(error.code)) {
      return report(new Error(name(device) + ' · ' + describe(error)), () => follow(device, operation));
    }
    if (!stream) return connection(device, name(device) + ' · ' + describe(error));
  } finally {
    stream?.close();
    if (watchers.get(key) === controller) watchers.delete(key);
  }
  const active = recordings.get(device)?.length || sessions.get(device)?.length;
  if (!controller.signal.aborted && (selected === device || active)) {
    connection(device, 'Disconnected from ' + name(device) + '.');
  }
}

function sync(list, initial = false) {
  devices = list;
  self = list.find(d => d.self)?.id;
  for (const id of disconnects.keys()) {
    if (!online(id)) connection(id);
  }
  for (const [key, controller] of watchers) {
    const id = key.split('/')[0];
    if (!online(id)) {
      controller.abort();
      watchers.delete(key);
      recordings.delete(id);
      sessions.delete(id);
    }
  }
  endpoints.clear();
  for (const picker of [source, output]) {
    const value = picker.value;
    picker.options = options(picker);
    picker.value = value;
    fallback(picker);
  }
  libraryDevices(list, listed, initial ? from() : null);
  if (local?.browser && mic && online(self) && !mic.sharing) {
    mic.share().catch(() => publish());
  }
  for (const d of list) {
    if (!online(d.id)) continue;
    followDevice(d.id);
  }
  render();
}

const [list, prefs] = await Promise.all([nodi.devices.list().catch(() => []), nodi.window.getSession().catch(() => null)]);
for (const [picker, key] of [[source, 'source'], [output, 'output']]) {
  const path = prefs?.[key];
  picker.value = Array.isArray(path) && (path.length === 2 || path[0] === 'browser') &&
    path.every(s => typeof s === 'string' && s && s.length <= 256) ? path : [picker === output ? 'file' : 'browser'];
  if (typeof prefs?.[key + 'Endpoint'] === 'string') picker.endpointName = prefs[key + 'Endpoint'];
}
sync(list, true);
nodi.devices.subscribe(sync);
await nodi.ready();
