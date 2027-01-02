import { ErrorCode } from '/sdk/nodi.js';
import { isSong, ref } from '../shared.js';
import { $, message, nodi, stream } from './common.js';

const capability = 'plugin.nodihq.recorder';
const browser = { value: 'browser', label: 'This browser', icon: 'app-window' };
const reasons = {
  [ErrorCode.DENIED]: 'Recorder unavailable or access denied',
  [ErrorCode.NOT_FOUND]: 'Recorder unavailable on this system',
  [ErrorCode.LOGIN_REQUIRED]: 'Admin login required',
  [ErrorCode.SYSTEM_ACCESS_OFF]: 'System access off',
};

export function recorderError(error) {
  if (error.code === ErrorCode.SYSTEM_ACCESS_OFF) return 'System access is off on the device running Recorder.';
  if (error.code === ErrorCode.FAILED && error.message) return error.message;
  if (error.code === ErrorCode.NOT_FOUND) return 'This input, output or playback is no longer available.';
  if (error.code === ErrorCode.DENIED) return 'Recorder is unavailable or access was denied.';
  if (error.code === ErrorCode.INVALID_INPUT) return 'Choose a different source or output.';
  if (error.code === ErrorCode.BUSY) return 'Recorder is busy.';
  return message(error);
}

export const request = (device, operation, input, prompt = true) =>
  nodi.devices.call({ device, capability, version: 1, operation, input, prompt });
export const control = ({ device, session }, action, fields = {}) =>
  request(device, 'control', { session, action, ...fields });

export function outputPicker(change) {
  const el = $('output');
  let devices = [], locked = false, selected, ready;
  const results = new Map();
  const pending = new Map();

  function render() {
    const available = locked || devices.some(({ id, online }) => {
      const result = results.get(id);
      return online && result && ![ErrorCode.DENIED, ErrorCode.NOT_FOUND].includes(result.error);
    });
    if (ready && (available || !pending.size)) {
      ready(available);
      ready = null;
    }
    el.hidden = !available;
    const options = [browser];
    for (const { id, name, online, self } of devices) {
      const result = results.get(id);
      const detail = !online ? 'Offline' : reasons[result?.error] ||
        (result?.outputs?.length === 0 ? 'No outputs' : '');
      const item = { value: id, label: name + (self ? ' (This device)' : ''), icon: 'monitor', detail, disabled: !!detail || locked };
      if (!detail) item.expandable = true;
      if (!detail && result?.outputs?.length) item.children = choices(result.outputs);
      options.push(item);
    }
    el.options = available ? options : [browser];
    el.value = selected ? [selected.device, selected.output] : [browser.value];
    el.fallbackLabel = selected?.label || browser.label;
  }

  function choices(outputs) {
    return outputs.map(o => ({ value: o.id, label: o.name, detail: o.default ? 'Default' : '' }));
  }
  function probe(device) {
    if (pending.has(device)) return pending.get(device);
    const check = nodi.call('outputs', { device }, { prompt: false })
      .catch(error => ({ error: error.code }))
      .then(result => {
        if (pending.get(device) !== check) return;
        pending.delete(device);
        results.set(device, result);
        render();
        return result;
      });
    pending.set(device, check);
    return check;
  }
  function refresh(list) {
    devices = list;
    const online = new Set(list.filter(d => d.online).map(d => d.id));
    for (const id of results.keys()) if (!online.has(id)) results.delete(id);
    for (const id of pending.keys()) if (!online.has(id)) pending.delete(id);
    for (const id of online) probe(id);
    render();
  }
  nodi.devices.subscribe(refresh);
  el.addEventListener('expand', async ({ detail: { path, loaded } }) => {
    if (loaded || locked || path.length !== 1) return;
    const [device] = path;
    if (!devices.some(d => d.id === device && d.online)) return;
    const result = await probe(device);
    if (!result) return;
    if (result.error && !reasons[result.error]) return el.setError(path, message({ code: result.error }));
    if (result.outputs?.length) el.setChildren(path, choices(result.outputs));
  });
  el.addEventListener('change', () => {
    const [device, output] = el.value;
    if (device === browser.value) return change(null);
    const name = results.get(device)?.outputs?.find(o => o.id === output)?.name;
    if (!locked && name) change({ device, output, label: devices.find(d => d.id === device).name + ' · ' + name });
    else render();
  });
  return {
    async init() {
      const list = await nodi.devices.list().catch(() => []);
      // Restore as soon as any device answers with a Recorder status.
      return new Promise(resolve => {
        ready = resolve;
        refresh(list);
      });
    },
    label(device, output) {
      const name = devices.find(d => d.id === device)?.name || 'Unavailable device';
      const speaker = results.get(device)?.outputs?.find(o => o.id === output);
      return name + ' · ' + (speaker?.name || output);
    },
    select(target, onlyBrowser = false) {
      selected = target;
      locked = onlyBrowser;
      render();
    },
  };
}

// Keep the entire queue when it fits. On overflow, begin at the playing file.
export function fileSource(songs, index, position, shuffle, repeat) {
  const encoder = new TextEncoder();
  function take(start) {
    const items = [];
    let size = 2;
    for (let i = start; i < songs.length && items.length < 5000; i++) {
      const item = ref(songs[i]);
      size += encoder.encode(JSON.stringify(item)).length + 1;
      if (size > 900000) break;
      items.push(item);
    }
    return items;
  }
  let items = take(0);
  if (items.length < songs.length && index) {
    items = take(index);
    index = 0;
  }
  return { type: 'files', items, index, position, shuffle, repeat };
}

async function* snapshots(connection) {
  const decoder = new TextDecoder();
  let rest = '';
  for (let bytes; (bytes = await connection.read()); ) {
    const lines = (rest + decoder.decode(bytes, { stream: true })).split('\n');
    rest = lines.pop();
    for (const line of lines) {
      const event = JSON.parse(line);
      if (event.error) throw { code: event.error };
      yield event.sessions || [];
    }
  }
}

async function openWatch(device, signal) {
  const connection = await stream('watch', { device }, signal);
  return { snapshots: snapshots(connection), close: () => connection.close() };
}

// The local proxy starts before Recorder has subscribed. Wait for Recorder's
// initial snapshot, then keep the same iterator and stream for the play reply.
export async function prepareWatch(device) {
  const connection = await openWatch(device);
  try {
    if ((await connection.snapshots.next()).done) throw { code: ErrorCode.UNAVAILABLE };
    return connection;
  } catch (error) {
    connection.close();
    throw error;
  }
}

function watch(target, snapshot, disconnected, prepared) {
  const abort = new AbortController();
  let connection, retry, confirm;

  async function connect() {
    if (abort.signal.aborted) return;
    let refresh = false, missing = false, failure;
    try {
      connection = prepared || await openWatch(target.device, abort.signal);
      // A silent stream gives us no evidence of failure. Ask for a fresh
      // snapshot if Recorder hasn't sent anything since the play request.
      if (prepared) confirm = setTimeout(() => {
        refresh = true;
        connection.close();
      }, 1500);
      prepared = null;
      for await (const sessions of connection.snapshots) {
        if (abort.signal.aborted) return;
        const state = sessions.find(s => s.id === target.session && s.plugin === nodi.app.id);
        if (confirm && !state) {
          // Drain queued updates for the previous session first. An ended
          // record with the actual error may follow in the same burst.
          if (!missing) {
            missing = true;
            clearTimeout(confirm);
            confirm = setTimeout(() => snapshot(null), 1500);
          }
          continue;
        }
        clearTimeout(confirm);
        confirm = null;
        missing = false;
        snapshot(state);
      }
    } catch (error) {
      failure = error;
    } finally {
      clearTimeout(confirm);
      confirm = null;
      connection?.close();
      if (!abort.signal.aborted && missing) snapshot(null);
      if (!abort.signal.aborted) {
        if (!refresh) disconnected(failure);
        retry = setTimeout(connect, refresh ? 0 : 3000);
      }
    }
  }
  connect();
  return () => {
    abort.abort();
    clearTimeout(retry);
    clearTimeout(confirm);
    connection?.close();
  };
}

// Keep reading positions while a queue fetch is in flight. Apply an order only
// to the revision that requested it, using the newest position and index.
export function follow(target, { update, ended, offline, error, recovered }, prepared) {
  let latest, revision, retry, reading = false, closed = false, systemAccessOff = false;
  let starting = !!prepared;
  const stop = watch(target, snapshot, failure => {
    latest = null;
    if (failure?.code === ErrorCode.SYSTEM_ACCESS_OFF) {
      if (!systemAccessOff) {
        systemAccessOff = true;
        error(recorderError(failure), true);
      }
    }
    offline();
  }, prepared);
  function snapshot(state) {
    if (systemAccessOff) {
      systemAccessOff = false;
      recovered?.();
    }
    if (starting && (!state || state.state === 'ended') && !state?.error) {
      error('Playback couldn’t start on this device.');
    }
    if (state?.state !== 'loading' || state?.error) starting = false;
    if (state?.error && state.error !== latest?.error) error(state.error);
    latest = state;
    if (!state || state.state === 'ended') return ended();
    state.received = performance.now();
    if (state.source.type === 'files' && revision !== state.source.revision) load();
    else update(state);
  }
  async function load() {
    if (reading || retry || closed) return;
    reading = true;
    try {
      while (!closed && latest && revision !== latest.source.revision) {
        const expected = latest.source.revision;
        const { items, order } = await request(target.device, 'items', { session: target.session }, false);
        if (!latest || closed || expected !== latest.source.revision) continue;
        if (!items.every(isSong) || items.length !== latest.source.count || order.length !== items.length ||
            !order.every(i => Number.isInteger(i) && items[i]) || new Set(order).size !== items.length) throw new Error();
        revision = expected;
        update(latest, { items, order });
      }
    } catch {
      if (closed) return;
      offline();
      if (latest) retry = setTimeout(() => { retry = null; load(); }, 3000);
    } finally {
      reading = false;
    }
  }
  return () => {
    closed = true;
    clearTimeout(retry);
    stop();
  };
}
