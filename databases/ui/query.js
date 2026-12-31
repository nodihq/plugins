import { el, box, button, open, receive, send, target, message } from './sdk.js';
import { exportCSV } from './connections.js';
import { header, valueCell, viewValue } from './grid.js';

// One row budget for all query tabs. Keep the cursor and export on the database device.
const results = new Set();
let retained = 0;
function trim() {
  for (const r of results) {
    if (retained <= 10000) break;
    const n = Math.min(r.rows.length, retained - 10000);
    if (!n) continue;
    r.rows.splice(0, n);
    retained -= n;
    r.offset += n;
    r.refresh();
  }
}

function resultView(tab, msg, output, next) {
  const panel = box('result'), grid = box('grid'), footer = box('status');
  const table = header(msg.columns), body = table.tBodies[0];
  const label = el('span', '', 'grow');
  const more = button('Load more', () => {
    r.paused = false;
    r.refresh();
    next();
  });
  const skip = button('Skip rest', () => {
    r.paused = false;
    r.refresh();
    next(true);
  });
  const download = button('Export CSV', () => {
    exportCSV(panel, tab.ref, { result: msg.result }, active => { r.exporting = active; r.refresh(); });
  });
  grid.append(table);
  footer.append(label, more, skip, download);
  panel.append(grid, footer);
  output.append(panel);
  let frame;
  const r = { rows: [], offset: 0, refresh, close, paused: false };
  results.add(r);
  const observer = new ResizeObserver(refresh);
  observer.observe(grid);
  grid.onscroll = refresh;
  function close() {
    retained -= r.rows.length;
    results.delete(r);
    observer.disconnect();
    cancelAnimationFrame(frame);
  }
  function refresh() {
    if (!frame) frame = requestAnimationFrame(draw);
  }
  function draw() {
    frame = 0;
    const n = r.rows.length;
    label.textContent = (r.count ?? n + r.offset) + ' rows' + (r.offset ? ' · ' + r.offset + ' earlier rows released' : '')
      + (r.limit ? ' · Display limit reached' : '') + (r.count > n + r.offset ? ' · ' + n + ' shown' : '');
    download.disabled = r.exporting || r.failed || (!r.paused && !r.complete);
    more.hidden = !r.paused || r.limit || r.failed;
    skip.hidden = !r.paused || r.failed;
    skip.disabled = more.disabled = r.exporting;
    const start = Math.min(n, Math.max(0, Math.floor(grid.scrollTop / 28) - 8));
    const end = Math.min(n, start + 20 + Math.ceil(grid.clientHeight / 28));
    const fragment = document.createDocumentFragment();
    function spacer(count) {
      if (!count) return;
      const row = el('tr', null, 'spacer'), td = el('td');
      td.colSpan = msg.columns.length + 1;
      td.style.height = count * 28 + 'px';
      row.append(td);
      fragment.append(row);
    }
    spacer(start);
    for (let i = start; i < end; i++) {
      const tr = el('tr'), index = r.offset + i;
      tr.append(el('td', index + 1, 'number'));
      r.rows[i].forEach((v, col) => tr.append(valueCell(v, () => viewValue(tab.ref, msg.result, index, col, msg.columns[col], v))));
      fragment.append(tr);
    }
    spacer(n - end);
    body.replaceChildren(fragment);
  }
  refresh();
  return r;
}

export function queryTab(tab, workspace) {
  const { ref, pane, state } = tab;
  const context = el('div', workspace.context(ref), 'context');
  context.title = context.textContent;
  const editor = box('editor'), sql = el('ui-textarea');
  sql.setAttribute('aria-label', 'SQL');
  sql.setAttribute('spellcheck', 'false');
  sql.placeholder = 'SQL';
  sql.value = state.sql || '';
  sql.oninput = () => { state.sql = sql.value; workspace.remember(); };
  sql.onkeydown = event => {
    if (event.ctrlKey && event.key === 'Enter') { event.preventDefault(); if (!run.disabled) execute(); }
  };
  editor.append(sql);
  const bar = box('bar');
  const run = button('Run', execute, 'primary'), cancel = button('Cancel', () => stop('Query canceled. Session closed.'));
  run.title = 'Run selection or all SQL (Ctrl+Enter)';
  cancel.disabled = true;
  const status = el('span', 'Query results are read-only.', 'grow muted');
  bar.append(run, cancel, status);
  const output = box('results');
  pane.append(context, editor, bar, output);
  let stream, controller, active, sets = [], failed;
  function clear() {
    for (const r of sets) r.close();
    sets = [];
    active = null;
    output.replaceChildren();
  }
  function busy(value) { run.disabled = value; cancel.disabled = !value; }
  function stop(reason) {
    controller?.abort();
    controller = null;
    stream?.close();
    stream = null;
    busy(false);
    for (const r of sets) { r.failed = true; r.refresh(); }
    if (reason) status.textContent = reason;
  }
  tab.close = () => { stop(); clear(); };
  function fail(e) {
    stop('Session closed.');
    output.append(el('div', message(e), 'feedback danger'));
  }
  function accept(msg) {
    if (msg.idle) status.textContent = 'Idle session closed. Run to reconnect.';
    if (msg.statement) {
      active = null;
      output.append(el('h3', 'Statement ' + msg.statement + ' · ' + msg.verb, 'statement'));
      if (msg.notRun) output.append(el('div', 'Not run', 'feedback muted'));
    }
    if ('affected' in msg) output.append(el('div', msg.affected + ' rows affected', 'feedback'));
    if (msg.executed) output.append(el('div', 'Completed.', 'feedback'));
    if (msg.failure) {
      failed = true;
      if (active) { active.failed = true; active.refresh(); }
      output.append(el('div', msg.failure, 'feedback danger'));
    }
    if (msg.columns) {
      active = resultView(tab, msg, output, skip => {
        status.textContent = 'Loading…';
        send(stream, skip ? { skip: true } : { more: true }).catch(fail);
      });
      sets.push(active);
    }
    if (msg.row) {
      active.rows.push(msg.row);
      retained++;
      trim();
      active.refresh();
    }
    if (msg.skipped) {
      active.failed = true;
      active.refresh();
      output.append(el('div', 'Remaining rows skipped.', 'feedback'));
    }
    if (msg.more || msg.complete) {
      Object.assign(active, { paused: !!msg.more, complete: !!msg.complete, limit: msg.limit, count: msg.count });
      active.refresh();
      status.textContent = msg.more ? 'More rows available.' : 'Running…';
    }
    if (msg.done) {
      busy(false);
      status.textContent = failed ? 'Stopped at the error.' : 'Done · Query results are read-only.';
    }
  }
  async function execute() {
    const selection = sql.value.slice(sql.selectionStart, sql.selectionEnd);
    const text = selection.trim() ? selection : sql.value;
    if (!text.trim() || run.disabled) return;
    clear();
    failed = false;
    busy(true);
    status.textContent = 'Running…';
    const current = (controller ??= new AbortController());
    try {
      if (!stream) {
        const started = await open(ref.device, 'query', target(ref), current.signal);
        if (current.signal.aborted) { started.close(); return; }
        stream = started;
        receive(started, msg => { if (stream === started) accept(msg); }).then(() => {
          if (stream === started) stop('Session closed.');
        }).catch(e => { if (stream === started) fail(e); });
      }
      await send(stream, { sql: text });
    } catch (e) { if (!current.signal.aborted) fail(e); }
  }
}
