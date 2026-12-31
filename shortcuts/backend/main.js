import nodi, { ErrorCode } from 'nodi';
import { byDevice, calendar, validate } from './model.js';
import { advance, nextDue, nextTime, schedule, validZone } from './schedule.js';
import { checkpoint, createJob, execute } from './run.js';

const items = new Map();
const running = new Map();
const queuedConfigs = new Map();
const slots = ['run-1', 'run-2', 'run-3', 'run-4'];
let loaded = false;
let lock = Promise.resolve();

// Serialize short read/modify/write sections only. A step never holds the lock.
function serial(call, fn) {
  const task = lock.then(async () => {
    if (!loaded) {
      items.clear();
      for (const key of await nodi.local.list(call)) {
        if (key.startsWith('item.')) {
          const item = await nodi.local.get(key, call);
          items.set(item.id, item);
        }
      }
      loaded = true;
    }
    return fn();
  });
  lock = task.catch(() => {});
  return task;
}

function uid() {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), x => x.toString(16).padStart(2, '0')).join('');
}

async function authorize(call) {
  try {
    await nodi.devices.call({ capability: 'system.files', version: 1, operation: 'roots', input: {} }, call);
  } catch (error) {
    if (error.code !== ErrorCode.SYSTEM_ACCESS_OFF) throw error;
  }
}

function restricted(name, handler) {
  nodi.on(name, async (input, call) => {
    await authorize(call);
    return serial(call, () => handler(input, call, items.get(input.id)));
  });
}

async function store(item, call) {
  await nodi.local.set('item.' + item.id, item, call);
  items.set(item.id, item);
}

const missing = { problem: 'This shortcut no longer exists.' };
const conflict = { problem: 'This shortcut changed. Open it again before saving.' };
const active = { problem: 'Stop the shortcut first.' };

function summary(run) {
  const { id, status, reason, started, elapsed } = run;
  return { id, status, reason, started, elapsed };
}

async function finish(item, run, call) {
  run.elapsed ??= Math.max(0, Date.now() - run.started);
  await checkpoint(run, call);
  const history = [summary(run), ...item.history];
  const expired = history.splice(50);
  const pending = item.pending?.id === run.id ? null : item.pending;
  queuedConfigs.delete(run.id);
  await store({ ...item, history, pending }, call);
  for (const old of expired) await nodi.local.remove('run.' + old.id, call);
}

async function interrupt(item, run, call) {
  if (['queued', 'running'].includes(run.status)) {
    run.status = 'interrupted';
    for (const step of run.steps) {
      if (step.status === 'running') step.status = 'interrupted';
    }
  }
  await finish(item, run, call);
}

async function enqueue(item, reason, call) {
  const run = { id: uid(), status: 'queued', started: Date.now(), reason, steps: [] };
  if (item.pending) {
    run.status = 'skipped';
    run.note = 'This shortcut is already running.';
    await finish(item, run, call);
  } else {
    await checkpoint(run, call);
    await store({ ...item, pending: summary(run) }, call);
    queuedConfigs.set(run.id, item.config);
  }
  return summary(run);
}

function queue() {
  return [...items.values()].filter(item => item.pending && !running.has(item.id))
    .sort((a, b) => a.pending.started - b.pending.started);
}

// Nodi serializes invocations of each timer name. Four execution timers let
// long-running steps overlap without holding up the schedule or device events.
async function dispatch(call) {
  let waiting = queue().length;
  for (const slot of slots) {
    if (!waiting) break;
    if ([...running.values()].some(job => job.slot === slot)) continue;
    await nodi.timers.set(slot, { at: new Date() }, call);
    waiting--;
  }
}

async function arm(call) {
  let at = Infinity;
  for (const item of items.values()) at = Math.min(at, nextDue(item) ?? Infinity);
  if (Number.isFinite(at)) await nodi.timers.set('schedule', { at: new Date(at) }, call);
  else await nodi.timers.remove('schedule', call);
  await dispatch(call);
}

async function tick(call, start) {
  const devices = await nodi.devices.list(call);
  const now = Date.now();
  for (let item of items.values()) {
    if (item.pending && !running.has(item.id) && (start || item.pending.status === 'running')) {
      const run = await nodi.local.get('run.' + item.pending.id, call);
      await interrupt(item, run, call);
      item = items.get(item.id);
    }
    const { schedule, reason } = advance(item, devices, start, now);
    const next = { ...item, schedule };
    if (reason) await enqueue(next, reason, call);
    else if (JSON.stringify(item.schedule) !== JSON.stringify(schedule)) await store(next, call);
  }
  await arm(call);
}

async function runNext(slot, call) {
  const work = await serial(call, async () => {
    const item = queue()[0];
    if (!item) return;
    const run = await nodi.local.get('run.' + item.pending.id, call);
    if (item.pending.status === 'running') {
      await interrupt(item, run, call);
      await dispatch(call);
      return;
    }
    run.started = Date.now();
    run.status = 'running';
    await store({ ...item, pending: summary(run) }, call);
    const job = createJob(run);
    const config = queuedConfigs.get(run.id) ?? item.config;
    queuedConfigs.delete(run.id);
    job.slot = slot;
    running.set(item.id, job);
    return { item, job, config };
  });
  if (!work) return;
  const { item, job } = work;
  try {
    await execute(work.config, job, call);
  } catch {
    job.run.status = 'failed';
    job.run.note = 'Could not save step progress.';
  } finally {
    await serial(call, async () => {
      running.delete(item.id);
      if (job.stopped) job.run.status = 'stopped';
      await finish(items.get(item.id), job.run, call);
      await dispatch(call);
    });
  }
}

nodi.onTimer('schedule', call => serial(call, () => tick(call, false)));
for (const slot of slots) nodi.onTimer(slot, call => runNext(slot, call));
nodi.onEvent('start', call => serial(call, () => tick(call, true)));
nodi.onEvent('devices', call => serial(call, () => tick(call, false)));

function publicTrigger(t) {
  const { type, at, days, amount, unit, device } = t;
  if (byDevice(t)) return { type, device };
  if (calendar(t)) return { type, at, days: type === 'weekly' ? days : undefined };
  return { type, amount, unit };
}

nodi.on('list', (_, call) => serial(call, () => ({
  items: [...items.values()].map(item => ({
    id: item.id, name: item.config.name, paused: item.config.paused,
    triggers: item.config.triggers.map(publicTrigger), zone: item.zone?.name,
    next: nextDue(item, true), last: item.history[0]?.status, pending: item.pending?.id,
  })),
})));

restricted('get', (_, call, item) => item
  ? { id: item.id, config: item.config, version: item.version, zone: item.zone?.name, pending: item.pending?.id }
  : missing);

restricted('save', async (input, call, item) => {
  if (input.id && !item) return missing;
  if (item && input.version !== item.version) return conflict;
  const devices = await nodi.devices.list(call);
  const config = input.config;
  const problem = validate(config, devices.find(d => d.self)?.id);
  if (problem) return { problem };
  const timed = config.triggers.some(calendar);
  const zone = timed ? input.zone : null;
  if (timed && !validZone(zone)) return { problem: 'Choose a valid time zone.' };
  const saved = {
    id: item?.id ?? uid(), config, zone, version: uid(),
    schedule: schedule(config, zone, devices, item),
    history: item?.history ?? [], pending: item?.pending ?? null,
  };
  await store(saved, call);
  await arm(call);
  return { id: saved.id, version: saved.version };
});

restricted('zones', async ({ zones }, call) => {
  if (!Array.isArray(zones) || !zones.every(validZone)) return { problem: 'Invalid time zone data.' };
  for (const item of items.values()) {
    if (!item.zone) continue;
    const zone = zones.find(z => z.name === item.zone.name);
    if (!zone || JSON.stringify(zone) === JSON.stringify(item.zone)) continue;
    const now = Date.now();
    const schedule = item.schedule.map((state, i) => {
      const t = item.config.triggers[i];
      return calendar(t) && state.due > now ? { due: nextTime(t, zone, now) } : state;
    });
    await store({ ...item, zone, schedule }, call);
  }
  await arm(call);
  return {};
});

restricted('delete', async (input, call, item) => {
  if (!item) return missing;
  if (input.version !== item.version) return conflict;
  if (item.pending) return active;
  await nodi.local.remove('item.' + item.id, call);
  items.delete(item.id);
  await arm(call);
  for (const run of item.history) await nodi.local.remove('run.' + run.id, call);
  return {};
});

restricted('run', async (input, call, item) => {
  if (!item) return missing;
  if (input.version !== item.version) return conflict;
  const run = await enqueue(item, { type: 'manual' }, call);
  await dispatch(call);
  return { run };
});

restricted('stop', async ({ run }, call, item) => {
  if (!item) return missing;
  if (!item.pending || item.pending.id !== run) return {};
  const job = running.get(item.id);
  if (job) job.stop();
  else {
    const data = await nodi.local.get('run.' + run, call);
    data.status = 'stopped';
    await finish(item, data, call);
  }
  return {};
});

function hasRun(item, id) {
  return item && typeof id === 'string' && (item.pending?.id === id || item.history.some(r => r.id === id));
}

restricted('history', async ({ run }, call, item) => {
  if (!item) return missing;
  if (!run) return { history: item.pending ? [item.pending, ...item.history].slice(0, 50) : item.history };
  if (!hasRun(item, run)) return { problem: 'This run is no longer available.' };
  return { run: await nodi.local.get('run.' + run, call) };
});

// The watcher never owns the run. Only send changed snapshots, with at most
// one write outstanding so slow or disconnected windows cannot stall a step.
nodi.on('watch', async ({ id, run }, call) => {
  await authorize(call);
  if (!await serial(call, () => hasRun(items.get(id), run))) return {};
  const encoder = new TextEncoder();
  let previous;
  while (!call.signal.aborted) {
    const job = running.get(id);
    const pending = items.get(id)?.pending?.id === run;
    const revision = pending ? job ? job.revision + ':' + job.progress : 'queued' : 'done';
    if (previous !== revision) {
      const data = job?.run.id === run ? job.run : await nodi.local.get('run.' + run, call);
      if (!data) break;
      await call.write(encoder.encode(JSON.stringify({ run: data, progress: pending && job?.progress }) + '\n'));
      previous = revision;
    }
    if (!pending) break;
    await new Promise(resolve => setTimeout(resolve, 200));
  }
  return {};
});
