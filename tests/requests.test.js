import assert from 'node:assert/strict';
import { test } from 'node:test';
import { blank } from '../requests/ui/model.js';
import { openPage, until } from './page.js';

const refused = () => { throw Object.assign(new Error('refused'), { code: 'FAILED' }); };
let pages = 0;

// Deletes a saved request that has a token on this device. Stops when an error is shown.
async function remove({ data = () => {}, store = () => {} }) {
  const request = { ...blank(), name: 'Orders', url: 'https://example.com', auth: { type: 'bearer', user: '', value: '', local: true } };
  const key = 'req.' + request.id;
  const stored = new Map([[key, request]]), calls = [];
  const page = openPage({
    data: {
      subscribe() {}, list: async () => [...stored.keys()], get: async key => structuredClone(stored.get(key)),
      async remove(key) { data(); stored.delete(key); },
    },
    devices: { async call({ operation, input }) { calls.push({ operation, input }); store(); return {}; } },
    menu: { open: async () => 'remove' },
  });
  const tree = page.$('#tree');
  let listed;
  tree.setChildren = (parent, items) => { if (parent === null) listed = items.map(item => item.id); };
  page.$('#library').value = 'saved';
  const { loadLibrary, bindTree, drawTree } = await import('../requests/ui/library.js?page=' + ++pages);
  await loadLibrary(drawTree);
  assert.deepEqual(listed, [key]);
  let refreshed = false;
  bindTree(() => {}, () => 'a', () => { drawTree(); refreshed = true; });
  tree.dispatchEvent(new CustomEvent('menu', { detail: { id: key, x: 0, y: 0 } }));
  await until(() => page.notices.length && (refreshed || stored.has(key)), 'the deletion fails');
  drawTree();
  return { key, stored: [...stored.keys()], listed, calls, refreshed, errors: page.notices.filter(n => n.kind === 'error').map(n => n.text) };
}

test('a request that cannot be deleted keeps its secrets', async () => {
  const { key, stored, listed, calls, errors } = await remove({ data: refused });
  assert.deepEqual({ stored, listed, calls }, { stored: [key], listed: [key], calls: [] });
  assert.equal(errors.length, 1);
});

test('a deleted request is gone when its secrets cannot be removed', async () => {
  const { key, stored, listed, calls, refreshed, errors } = await remove({ store: refused });
  assert.deepEqual({ stored, listed, refreshed }, { stored: [], listed: [], refreshed: true });
  assert.deepEqual(calls, [{ operation: 'store', input: { scope: key, keep: [], set: {} } }]);
  assert.deepEqual(errors, ['Deleted, but its saved secrets could not be removed from this device.']);
});
