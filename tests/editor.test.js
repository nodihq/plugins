import assert from 'node:assert/strict';
import { test } from 'node:test';
import { connection, openPage, stub, until } from './page.js';

stub('monaco.js', 'export const editor = { setModelLanguage() {} };');
stub('model.js', `
  export const language = () => 'plaintext';
  export const view = {
    model: null, getModel() { return this.model; }, setModel(model) { this.model = model; },
    getPosition() {}, saveViewState() {}, layout() {}, onDidChangeCursorPosition() {},
  };
  export function documentModel(path, text) {
    const changed = [];
    let version = 1;
    const model = {
      getVersionId: () => version, getAlternativeVersionId: () => version, getValueLength: () => text.length,
      onDidChangeContent: run => changed.push(run), dispose() {},
      type(value) { text = value; version++; for (const run of changed) run(); },
    };
    return { model, format: '', contents: () => text };
  }
`);
const file = { device: 'd', path: '/note.txt' };
let pages = 0;

// Opens a file with the text "base" and changes it to "mine".
async function edited() {
  const disk = { text: 'base', time: 1 };
  const put = text => { disk.text = text; disk.time++; };
  const version = () => ({ size: disk.text.length, time: disk.time });
  const same = (a, b) => a.size === b.size && a.time === b.time;
  const hold = { read: null, write: null };
  const page = openPage({
    app: { id: 'nodihq.editor' },
    devices: {
      call: async () => ({ info: { ...version(), kind: 'file' } }),
      async open({ operation, input }) {
        const c = connection();
        if (operation === 'read') {
          const bytes = new TextEncoder().encode(disk.text);
          await hold.read;
          const parts = [bytes, null];
          c.read = async () => parts.shift();
          return c;
        }
        // Answer like the backend of the plugin.
        if (!same(input.expected, version())) {
          c.push({ conflict: version() });
          c.push(null);
          return c;
        }
        c.end = async () => {
          await hold.write;
          put(c.sent);
          c.push({ saved: version() });
          c.push(null);
        };
        c.push({ ready: true });
        return c;
      },
    },
  });
  const query = '?page=' + ++pages;
  const tabs = await import('../editor/ui/tabs.js' + query);
  const { view } = await import('../editor/ui/model.js' + query);
  await tabs.openFile(file);
  view.model.type('mine');
  const save = page.$('#save');
  const settled = () => until(() => save.textContent === 'Save' && !tabs.findTab(file).busy, 'the save ends');
  return {
    ...page, disk, put, hold, view, settled, text: () => tabs.findTab(file).contents(),
    async save() { save.click(); await settled(); },
    dirty: () => !save.disabled, question: () => page.notices.findLast(n => n.open)?.text,
  };
}
const changed = 'This file changed on disk.';

test('a save over a changed file asks first', async () => {
  const page = await edited();
  page.put('theirs');
  await page.save();
  assert.equal(page.question(), changed);
  page.answer('Cancel');
  assert.deepEqual([page.disk.text, page.text(), page.dirty()], ['theirs', 'mine', true]);
});

test('Overwrite replaces only the version that the question was about', async () => {
  const page = await edited();
  page.put('theirs');
  await page.save();
  page.put('newer');
  page.answer('Overwrite');
  await page.settled();
  assert.deepEqual([page.disk.text, page.question()], ['newer', changed]);
  page.answer('Overwrite');
  await page.settled();
  assert.deepEqual([page.disk.text, page.question(), page.dirty()], ['mine', undefined, false]);
});

test('text typed during a save stays unsaved', async () => {
  const page = await edited();
  const wait = Promise.withResolvers();
  page.hold.write = wait.promise;
  page.$('#save').click();
  page.view.model.type('mine and more');
  wait.resolve();
  await page.settled();
  assert.deepEqual([page.disk.text, page.text(), page.dirty()], ['mine', 'mine and more', true]);
  await page.save();
  assert.deepEqual([page.disk.text, page.dirty()], ['mine and more', false]);
});

test('text typed during a reload is not replaced', async () => {
  const page = await edited();
  page.put('theirs');
  await page.save();
  const wait = Promise.withResolvers();
  page.hold.read = wait.promise;
  page.answer('Reload');
  page.view.model.type('mine and more');
  wait.resolve();
  await page.settled();
  assert.deepEqual([page.text(), page.dirty()], ['mine and more', true]);
});
