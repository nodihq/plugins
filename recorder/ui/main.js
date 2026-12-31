import { $, ErrorCode, nodi, call, open, connectionErrors, deviceName, describe, element, report, time } from './common.js';
import { libraryDevices, selected, changed, refresh } from './library.js';
import { BrowserInput, monitor, peak, receive } from './audio.js';

const source = $('source'), output = $('output');
const record = $('record'), listen = $('listen');
const port = nodi.ports.output('source', { element: source });
const bars = Array.from({ length: 40 }, () => element('i'));
$('level').append(...bars);
const endpoints = new Map(), watchers = new Map(), recordings = new Map(), sessions = new Map();
const errors = new Set();
const disconnects = new Map();
const ended = new Set();
let devices = [], self, mic, local, recordingPending, listeningPending, lastPort, meterTimer, clock;
const isBrowser = picker => picker.value[0] === 'browser';
const from = () => isBrowser(source) ? self : source.value[0];
const input = () => isBrowser(source) ? mic?.id : source.value[1];
const online = id => devices.some(d => d.id === id && d.online);
const name = id => {
  const device = devices.find(d => d.id === id);
  return device ? deviceName(device) : 'Device';
};
const all = map => [...map.values()].flat();
const currentRecording = () => (recordings.get(from()) || []).find(r => r.input === input());
const currentSession = () => (sessions.get(output.value[0]) || []).find(s =>
  s.output === output.value[1] && s.source.device === from() && s.source.input === input());

function options() {
  const choices = [{ value: 'browser', label: 'This browser', icon: 'app-window' }];
  for (const d of [...devices].sort((a, b) => Number(b.self) - Number(a.self))) {
    const detail = !d.online ? 'Offline' : '';
    choices.push({ value: d.id, label: deviceName(d), icon: 'monitor',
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
function label(picker) {
  if (isBrowser(picker)) return 'This browser';
  const [id, endpoint] = picker.value;
  const data = endpoints.get(id);
  const item = data && children(picker, data).find(d => d.value === endpoint);
  return item ? name(id) + ' · ' + item.label : picker.fallbackLabel || name(id);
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
    picker.fallbackLabel = label(picker);
    stopLocal();
    level(0);
    if (picker === source) libraryDevices(devices, connection, from());
    nodi.window.setSession({ source: source.value, output: output.value,
      sourceName: label(source), outputName: label(output) }).catch(() => {});
    render();
  });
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
  if (!mic || recordingPending || listeningPending || local?.browser) return;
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

function render() {
  releaseMic();
  publish();
  const rec = currentRecording(), live = currentSession();
  const listening = !!(local || live);
  const pending = !!(recordingPending || listeningPending);
  source.disabled = output.disabled = pending;
  listen.disabled = record.disabled = pending;
  $('deck').classList.toggle('recording', !!rec);
  $('recText').textContent = rec ? 'Stop' : 'Record';
  $('listenText').textContent = listening ? 'Stop' : 'Listen';
  listen.setAttribute('aria-pressed', String(listening));
  record.setAttribute('aria-pressed', String(!!rec));
  $('state').textContent = pending ? 'Connecting…' : rec && listening ? 'Recording · Listening' :
    rec ? 'Recording' : listening ? 'Listening' : 'Ready';
  const running = $('running');
  running.replaceChildren();
  const timers = [];
  function add(text, stop, recording) {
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
    button.addEventListener('click', stop);
    row.append(button);
    running.append(row);
  }
  for (const r of all(recordings)) {
    if (r !== rec) add('Recording · ' + name(r.device) + ' · ' + r.label, () => finish(r), r);
  }
  for (const s of all(sessions)) {
    if (s !== live) add('Listening · ' + name(s.source.device) + ' → ' + name(s.device), () => stopLive(s));
  }
  if (rec) timers.push([$('elapsed'), rec]);
  else $('elapsed').textContent = '00:00';
  clearInterval(clock);
  const update = () => {
    for (const [node, r] of timers) node.textContent = time((performance.now() - r.start) / 1000);
  };
  update();
  if (timers.length) clock = setInterval(update, 250);
  if (!listening && !rec) level(0);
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
async function start(recording) {
  if (recordingPending || listeningPending) return;
  const browser = isBrowser(source), here = !recording && isBrowser(output);
  const device = from();
  if ((!browser && !online(device)) || (!here && !recording && !online(output.value[0]))) {
    return report(new Error('The selected device is offline.'), () => start(recording));
  }
  const controller = new AbortController();
  if (recording) recordingPending = true;
  else listeningPending = true;
  try {
    if (here) local = { player: monitor(), browser };
    const current = browser ? ensureMic() : null;
    const key = input();
    const opts = { signal: controller.signal, timeout: browser ? 300000 : 30000 };
    if (recording) {
      const task = call(device, 'record', { input: key }, opts);
      render();
      const [result] = await Promise.all([task, current?.share()]);
      const list = recordings.get(device) || [];
      if (!ended.has(result.id) && !list.some(r => r.id === result.id)) {
        recordings.set(device, [...list, { id: result.id, input: key, label: label(source), device, start: performance.now() }]);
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
        receive(connection, owner.player, level).catch(error => {
          if (local !== owner) return;
          stopLocal();
          report(error, () => start(false));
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
      source.options = options();
      port.setAvailable(false).catch(() => {});
    }
    report(error, () => start(recording));
  } finally {
    recordingPending = listeningPending = false;
    render();
  }
}
record.addEventListener('click', () => {
  const r = currentRecording();
  if (r) finish(r);
  else start(true);
});
listen.addEventListener('click', () => {
  if (local) { stopLocal(); render(); return; }
  const s = currentSession();
  if (s) stopLive(s);
  else start(false);
});

function update(device, data) {
  if (data.levels) {
    if (device === from() && (currentRecording() || currentSession()) && !isBrowser(source)) {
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
    picker.options = options();
    picker.value = value;
  }
  libraryDevices(list, connection, initial ? from() : null);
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
  picker.value = Array.isArray(path) && path.length === 2 && path.every(s => typeof s === 'string' && s && s.length <= 256)
    ? path : ['browser'];
  if (typeof prefs?.[key + 'Name'] === 'string') picker.fallbackLabel = prefs[key + 'Name'];
}
sync(list, true);
nodi.devices.subscribe(sync);
await nodi.ready();
