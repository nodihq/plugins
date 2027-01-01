import assert from 'node:assert/strict';
import { test } from 'node:test';
import { connection, openPage, stub, until } from './page.js';

stub('connections.js', 'export const exportCSV = () => {};');
let pages = 0;

async function open(file) {
  const calls = [];
  const page = openPage({
    devices: {
      async open({ operation }) {
        const c = connection();
        calls.push({ operation, c });
        return c;
      },
    },
  });
  return { ...page, calls, module: await import(`../databases/ui/${file}?page=${++pages}`) };
}
const workspace = { context: () => 'Test', remember() {}, label() {} };
const lines = text => text.trim().split('\n').map(line => JSON.parse(line));

for (const [name, selected, sent] of [
  ['the selection alone', [0, 2], 'A;'],
  ['the whole page without a selection', [3, 3], 'A;  DROP TABLE b;'],
  ['nothing for a blank selection', [2, 4], null],
]) {
  test('Run sends ' + name, async () => {
    const { calls, module } = await open('query.js');
    const pane = document.createElement('div');
    module.queryTab({ ref: { device: 'd', id: 'one' }, pane, state: { sql: 'A;  DROP TABLE b;' } }, workspace);
    const sql = pane.find(node => node.tagName === 'ui-textarea');
    [sql.selectionStart, sql.selectionEnd] = selected;
    pane.find(node => node.textContent === 'Run').click();
    if (sent === null) {
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(calls.length, 0);
      return;
    }
    await until(() => calls[0]?.c.sent.endsWith('\n'), 'the query is sent');
    assert.deepEqual(lines(calls[0].c.sent), [{ sql: sent }]);
  });
}

// Opens a table, renames the key of the first row and deletes the third row.
async function edited() {
  const page = await open('grid.js');
  const pane = document.createElement('div');
  const tab = { ref: { device: 'd', id: 'one', table: 't', kind: 'sqlite' }, pane, state: { page: 0, filters: [] } };
  page.module.tableTab(tab, workspace);
  const [{ c }] = page.calls;
  const column = (name, key) => ({ name, type: 'TEXT', key });
  c.push({ shape: { columns: [column('a', true), column('b', true), column('v', false)] } });
  c.push({ columns: ['a', 'b', 'v'], result: 'r' });
  for (const row of [['1', 'x', 'one'], ['1', 'y', 'two'], ['2', 'x', 'three']]) c.push({ row });
  c.push({ page: 0, more: false });
  const button = label => pane.find(node => node.tagName === 'ui-button' && (node.title ?? node.textContent) === label);
  await until(() => button('Save'), 'the table opens');
  const cell = (row, col) => pane.find(node => node.tagName === 'tbody').children[row].children[col + 1];
  cell(0, 1).click();
  page.$('#cell ui-textarea').value = 'z';
  page.$('#apply').click();
  pane.find(node => node.tagName === 'tbody').children[2].children[0].click();
  button('Delete selected row').click();
  button('Save').click();
  await until(() => page.calls[1]?.c.sent.includes('prepare'), 'the changes are sent');
  return { ...page, tab, pane, cell, save: page.calls[1].c };
}
const done = page => page.notices.some(n => n.kind === 'done');
const failed = page => page.notices.some(n => n.kind === 'error');

test('saving names the rows by their original keys', async () => {
  const page = await edited();
  assert.deepEqual(lines(page.save.sent), [
    { row: 1, keys: { a: '1', b: 'x' }, values: { b: 'z' }, action: 'update' },
    { row: 3, keys: { a: '2', b: 'x' }, values: {}, action: 'delete' },
    { action: 'prepare' },
  ]);
  page.save.push({ ready: true });
  await until(() => page.save.sent.includes('commit'), 'the commit is sent');
  assert.equal(done(page), false);
  page.save.push({ saved: true });
  page.save.push(null);
  await until(() => done(page), 'the save is reported');
  assert.equal(page.tab.dirty, false);
});

for (const [name, answer] of [
  ['the device refuses a row', c => c.push({ error: 'Row 3. Someone else changed or deleted this row.' })],
  ['the confirmation is lost', c => { c.push({ ready: true }); c.push(null); }],
]) {
  test('edits stay when ' + name, async () => {
    const page = await edited();
    answer(page.save);
    await until(() => failed(page) && !page.pane.inert, 'the failure is reported');
    assert.equal(done(page), false);
    assert.equal(page.tab.dirty, true);
    assert.equal(page.cell(0, 1).textContent, 'z');
  });
}
