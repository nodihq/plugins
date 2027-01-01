import assert from 'node:assert/strict';
import { test } from 'node:test';
import { openPage, until } from './page.js';

const config = {
  name: 'Nightly', paused: false, triggers: [{ type: 'interval', amount: 1, unit: 'hours' }],
  main: [{ type: 'wait', unit: 'seconds', amount: 1 }], success: [], failure: [],
};
const refused = () => { throw Object.assign(new Error('refused'), { code: 'FAILED' }); };
let pages = 0;

// A device runs the real backend and keeps what it stores in a map.
async function device(id) {
  const stored = new Map(), handlers = {};
  const d = { id, stored, handlers, refuse: () => false };
  const change = run => async (name, ...rest) => { if (d.refuse(name)) refused(); return run(name, ...rest); };
  globalThis.backends[id] = {
    on: (name, run) => { handlers[name] = run; }, onTimer() {}, onEvent() {},
    local: {
      list: async () => [...stored.keys()], get: async key => JSON.parse(stored.get(key) ?? 'null'),
      set: change((key, value) => { stored.set(key, JSON.stringify(value)); }), remove: change(key => { stored.delete(key); }),
    },
    timers: { set: change(() => {}), remove: change(() => {}) },
    devices: { list: async () => [{ id, self: true }], call: async () => ({ roots: ['/'] }) },
  };
  await import('../shortcuts/backend/main.js?page=' + pages + '&device=' + id);
  return d;
}

// Opens the shortcut of device a, chooses device b and saves.
async function move({ refuse = {}, lose = () => false }) {
  pages++;
  globalThis.backends = {};
  const a = await device('a'), b = await device('b'), both = { a, b };
  const run = { id: 'r1', status: 'succeeded', started: 1, reason: { type: 'manual' } };
  const old = { id: 'old', config, version: 'v1', zone: null, schedule: [{ due: Date.now() + 3600000 }], history: [run], pending: null };
  a.stored.set('item.old', JSON.stringify(old));
  a.stored.set('run.r1', JSON.stringify({ ...run, steps: [] }));
  const page = openPage({
    devices: {
      list: async () => [{ id: 'a', name: 'A', self: true }, { id: 'b', name: 'B', online: true }], subscribe() {},
      async call({ device, operation, input }) {
        const out = await both[device].handlers[operation](structuredClone(input), {});
        if (lose(device, operation)) throw Object.assign(new Error('lost'), { code: 'UNAVAILABLE' });
        return structuredClone(out);
      },
    },
  });
  page.$('#history').pop = () => false;
  await import('../shortcuts/ui/main.js?page=' + pages);
  const workspace = page.$('#workspace');
  page.$('#list').children[0].click();
  await until(() => !workspace.inert, 'the shortcut opens');
  for (const [id, test] of Object.entries(refuse)) both[id].refuse = test;
  page.$('#editor').find(node => node['aria-label'] === 'Runs on').change('b');
  page.$('#save').click();
  await until(() => !workspace.inert, 'the move ends');
  const items = d => [...d.stored].filter(([key]) => key.startsWith('item.')).map(([, text]) => JSON.parse(text).config);
  return { a: items(a), b: items(b), errors: page.notices.filter(n => n.kind === 'error').map(n => n.text) };
}

test('a shortcut moves to another device', async () => {
  const { a, b, errors } = await move({});
  assert.deepEqual({ a, b, errors }, { a: [], b: [config], errors: [] });
});

for (const [name, faults] of Object.entries({
  'the new device cannot store it': { refuse: { b: key => key.startsWith('item.') } },
  'the old device cannot delete it': { refuse: { a: key => key.startsWith('item.') } },
  'the old device cannot reset its timer': { refuse: { a: key => key === 'schedule' } },
  'the old device cannot clear the history': { refuse: { a: key => key.startsWith('run.') } },
  'the answer to the deletion is lost': { lose: (id, operation) => id === 'a' && operation === 'delete' },
  'the answer to the first copy is lost': { lose: (id, operation) => id === 'b' && operation === 'save' },
  'the new device cannot resume it': {
    // The first copy works. The second write, which resumes it, does not.
    refuse: { b: (writes => key => key.startsWith('item.') && ++writes > 1)(0) },
  },
})) {
  test('a move keeps the shortcut when ' + name, async () => {
    const { a, b, errors } = await move(faults);
    const all = [...a, ...b];
    assert.ok(all.length, 'both devices lost the shortcut');
    for (const copy of all) assert.deepEqual({ ...copy, paused: false }, config);
    assert.ok(all.filter(copy => !copy.paused).length <= 1, 'it would run on both devices');
    assert.ok(errors.length, 'the failure is not reported');
  });
}
