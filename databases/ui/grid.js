import { ErrorCode } from '/sdk/nodi.js';
import { $, el, box, button, icon, options, read, receive, open, send, target, nodi, banner, error, message, ask, issue } from './sdk.js';
import { exportCSV } from './connections.js';

function activate(node, run) {
  node.tabIndex = 0;
  node.onclick = run;
  node.onkeydown = event => {
    if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); run(event); }
  };
}
function cellText(cell, value) {
  const preview = value !== null && typeof value === 'object';
  cell.classList.toggle('special', value == null || value === '' || preview);
  if (value === undefined) cell.textContent = 'DEFAULT';
  else if (value === null) cell.textContent = 'NULL';
  else if (value === '') cell.textContent = "''";
  else if (!preview) cell.textContent = value;
  else if ('bytes' in value) cell.textContent = value.bytes + ' B · ' + value.text + (value.bytes > 12 ? '…' : '');
  else cell.textContent = value.text + '…';
}

export function header(names, sort, label) {
  const table = el('table'), row = table.createTHead().insertRow();
  row.append(el('th', '#', 'number'));
  for (const name of names) {
    const th = el('th', label?.(name) || name, sort ? 'sort' : '');
    th.title = name;
    if (sort) activate(th, () => sort(name));
    row.append(th);
  }
  table.createTBody();
  return table;
}
export function valueCell(value, run) {
  const td = el('td');
  cellText(td, value);
  activate(td, run);
  return td;
}

export function viewValue(ref, result, row, column, name, value, apply, loaded) {
  const dialog = $('#cell'), field = $('#cell ui-textarea'), nil = $('#cell ui-checkbox'), ok = $('#apply');
  const preview = typeof value === 'object' && value !== null;
  const binary = preview && 'bytes' in value;
  dialog.heading = name + (binary ? ' · Hex' : '');
  banner($('#cell ui-banner'), '');
  nil.hidden = ok.hidden = !apply;
  nil.checked = value === null;
  nil.disabled = ok.disabled = preview;
  field.toggleAttribute('readonly', !apply || preview);
  field.disabled = nil.checked;
  nil.onchange = () => { field.disabled = nil.checked; };
  field.value = preview ? 'Loading…' : value ?? '';
  ok.onclick = () => {
    const next = nil.checked ? null : field.value;
    if (binary && next !== null && !/^([0-9a-f]{2})*$/i.test(next)) {
      banner($('#cell ui-banner'), 'Enter hexadecimal pairs.'); return;
    }
    apply(next, value);
    dialog.close();
  };
  const abort = new AbortController();
  dialog.addEventListener('close', () => abort.abort(), { once: true });
  dialog.showModal();
  if (!preview) return;
  const parts = [];
  read(ref.device, 'value', { result, row, column }, msg => parts.push(msg.part), abort.signal).then(() => {
    if (abort.signal.aborted) return;
    field.value = value = parts.join('');
    loaded?.(value);
    field.toggleAttribute('readonly', !apply);
    nil.disabled = ok.disabled = false;
  }).catch(e => { if (!abort.signal.aborted) banner($('#cell ui-banner'), message(e)); });
}

function structure(shape) {
  const node = box('structure');
  const table = header(['Column', 'Type', 'Nullable', 'Default', 'Primary key']);
  shape.columns.forEach((c, i) => {
    const row = table.tBodies[0].insertRow();
    for (const v of [i + 1, c.name, c.type, c.nullable ? 'Yes' : 'No', c.default ?? '—', c.key ? 'Yes' : '']) row.append(el('td', v));
  });
  node.append(table, el('pre', 'Indexes', 'muted'));
  for (const index of shape.indexes || ['No indexes']) node.append(el('pre', index));
  return node;
}

function filter(shape, add) {
  const dialog = $('#filter'), op = $('#op'), column = $('#column'), value = $('#term');
  options(column, shape.columns.map(c => [c.name, c.name]));
  op.value = 'eq';
  value.value = '';
  value.disabled = false;
  op.onchange = () => { value.disabled = op.value === 'null'; };
  $('#filter-apply').onclick = () => {
    dialog.close();
    add({ column: column.value, op: op.value, value: value.value });
  };
  dialog.showModal();
}

export function tableTab(tab, workspace, initialError) {
  const { ref, pane, state } = tab;
  const details = state.type === 'structure';
  let abort, shape, result, rows, grid, selected, undo, editable, busy = false;
  let save, revert, remove, status, saveController;
  const params = () => ({ ...target(ref), sort: state.sort, direction: state.direction, filters: state.filters });
  const changed = () => rows.filter(r => r.insert || r.deleted || r.values.size);
  function mark() {
    const count = changed().length;
    tab.dirty = count > 0;
    workspace.label(tab);
    if (!editable) return;
    revert.disabled = !undo.length;
    remove.disabled = !selected || selected.deleted;
    save.disabled = !count;
    status.textContent = count ? count + ' changed' : rows.length + ' rows';
  }
  function mutate(change, reverse) {
    undo.push(reverse);
    change();
    draw();
  }
  function navigate(next) {
    if (busy) return;
    const go = () => {
      if (busy) return;
      tab.dirty = false;
      workspace.label(tab);
      Object.assign(state, next);
      workspace.remember();
      load();
    };
    if (tab.dirty) ask('Discard unsaved changes to ' + ref.table + '?', 'Discard', go);
    else go();
  }
  function sort(name) {
    navigate({ sort: name, direction: state.sort === name && state.direction === 'asc' ? 'desc' : 'asc', page: 0 });
  }
  function select(row, tr) {
    selected = row;
    grid.querySelector('.selected')?.classList.remove('selected');
    tr.classList.add('selected');
    mark();
  }
  function draw() {
    const table = header(shape.columns.map(c => c.name), sort, name => {
      const key = shape.columns.find(c => c.name === name).key ? ' ◆' : '';
      return name + key + (name === state.sort ? state.direction === 'asc' ? ' ↑' : ' ↓' : '');
    });
    rows.forEach((row, i) => {
      const tr = table.tBodies[0].insertRow();
      tr.className = row.deleted ? 'removed' : row.insert ? 'added' : '';
      if (row === selected) tr.classList.add('selected');
      const number = el('td', row.insert ? '+' : state.page * 200 + i + 1, 'number');
      activate(number, () => select(row, tr));
      tr.append(number);
      shape.columns.forEach(({ name }, col) => {
        const edited = row.values.has(name);
        const value = edited ? row.values.get(name) : row.data[col];
        const apply = (next, original) => {
          const initial = row.originals.get(col) ?? row.data[col];
          const set = v => v === undefined || v === initial ? row.values.delete(name) : row.values.set(name, v);
          if (next !== original || value === undefined) mutate(() => set(next), () => set(edited ? value : undefined));
        };
        const td = valueCell(value, () => {
          select(row, tr);
          viewValue(ref, result, i, col, name, value, editable && !row.deleted ? apply : null,
            original => { if (!edited) row.originals.set(col, original); });
        });
        if (edited) td.classList.add('edited');
        tr.append(td);
      });
    });
    const { scrollTop, scrollLeft } = grid;
    grid.replaceChildren(table);
    grid.scrollTo(scrollLeft, scrollTop);
    mark();
  }

  async function commit() {
    if (busy) return;
    const changes = [];
    for (const row of changed()) {
      const keys = Object.create(null);
      if (!row.insert) {
        for (const [i, col] of shape.columns.entries()) {
          if (!col.key) continue;
          const original = row.originals.get(i) ?? row.data[i];
          if (original == null) {
            error(issue('The original primary key is missing.'));
            return;
          }
          if (typeof original === 'object') {
            error(issue('Open the full primary key in row ' + (rows.indexOf(row) + 1) + ' before saving.'));
            return;
          }
          keys[col.name] = original;
        }
      }
      changes.push({ row: state.page * 200 + rows.indexOf(row) + 1, keys, values: Object.fromEntries(row.values),
        action: row.insert ? 'insert' : row.deleted ? 'delete' : 'update' });
    }
    saveController = new AbortController();
    const { signal } = saveController;
    const notice = nodi.notices.show({ kind: 'progress', text: 'Saving changes to ' + ref.table + '…', progress: null,
      actions: [{ label: 'Cancel', run: () => saveController.abort() }] });
    busy = pane.inert = true;
    let stream;
    const close = () => stream?.close();
    try {
      stream = await open(ref.device, 'save', target(ref), signal);
      if (signal.aborted) return;
      signal.addEventListener('abort', close, { once: true });
      let saved = false;
      const write = async () => {
        for (const change of changes) await send(stream, change);
        await send(stream, { action: 'prepare' });
      };
      const accept = msg => {
        if (msg.ready && !signal.aborted) {
          // Acknowledge only after every change has finished on the device.
          send(stream, { action: 'commit' }).catch(close);
        }
        if (msg.saved) saved = true;
      };
      const [reading, writing] = await Promise.allSettled([receive(stream, accept), write()]);
      if (signal.aborted) return;
      if (reading.status === 'rejected') throw reading.reason;
      if (!saved) throw writing.reason || issue('The save could not be confirmed. Reload before trying again.');
      tab.dirty = false;
      workspace.label(tab);
      nodi.notices.show({ kind: 'done', text: 'Changes saved.' });
      load();
    } catch (e) {
      if (!signal.aborted) error(e);
    } finally {
      signal.removeEventListener('abort', close);
      close();
      notice.close();
      saveController = null;
      busy = pane.inert = false;
    }
  }

  function render(more) {
    const bar = box('bar');
    const hasKey = shape.columns.some(c => c.key);
    const reason = ref.file ? 'Opened read-only.' : ref.kind === 'clickhouse' ? 'ClickHouse is read-only.'
      : shape.view ? 'Views are read-only.' : !hasKey ? 'Editing requires a primary key.' : '';
    editable = !reason;
    bar.append(icon('refresh-cw', 'Reload', () => navigate({})),
      button('Structure', () => workspace.add('structure', ref)),
      button('Filter', () => filter(shape, value => navigate({ filters: [...state.filters, value], page: 0 }))),
      icon('download', 'Export CSV', () => exportCSV(pane, ref, params())));
    if (editable) {
      const add = icon('plus', 'Add row', () => {
        const row = { data: [], values: new Map(), originals: new Map(), insert: true };
        mutate(() => { rows.push(row); selected = row; }, () => { rows.pop(); selected = null; });
        grid.scrollTop = grid.scrollHeight;
      });
      remove = icon('trash', 'Delete selected row', () => {
        const row = selected, i = rows.indexOf(row);
        mutate(() => { if (row.insert) rows.splice(i, 1); else row.deleted = true; selected = null; },
          () => { if (row.insert) rows.splice(i, 0, row); else row.deleted = false; selected = row; });
      });
      revert = icon('undo-2', 'Undo', () => { undo.pop()?.(); draw(); });
      save = button('Save', commit, 'primary');
      bar.append(el('span', '', 'grow'), add, remove, revert, save);
    }
    const filters = box('bar filters');
    state.filters.forEach((f, index) => {
      const label = f.column + ' ' + ({ eq: '=', contains: 'contains', gt: '>', lt: '<', null: 'is null' })[f.op] +
        (f.op === 'null' ? '' : ' ' + f.value);
      const clear = button(null, () => navigate({ filters: state.filters.filter((_, i) => i !== index), page: 0 }));
      clear.append(el('span', label + ' ×', 'label'));
      clear.title = 'Remove filter · ' + label;
      filters.append(clear);
    });
    const footer = box('status');
    const prev = icon('chevron-left', 'Previous page', () => navigate({ page: state.page - 1 }));
    const next = icon('chevron-right', 'Next page', () => navigate({ page: state.page + 1 }));
    prev.disabled = !state.page; next.disabled = !more;
    status = el('span', rows.length + ' rows');
    footer.append(el('span', reason + (!hasKey ? ' Page order may vary without a primary key.' : ''), 'grow'),
      status, prev, el('span', 'Page ' + (state.page + 1)), next);
    grid = box('grid');
    pane.append(bar, filters, grid, footer);
    draw();
  }

  function load() {
    tab.resume = null;
    abort?.abort();
    abort = new AbortController();
    const { signal } = abort;
    rows = []; undo = []; selected = null;
    const heading = el('div', workspace.context(ref), 'context');
    heading.title = heading.textContent;
    const loading = el('ui-empty', 'Loading…');
    const top = [heading];
    if (ref.file) {
      const bar = box('bar');
      bar.append(button('Save as connection', () => workspace.saveFile(ref)));
      top.push(bar);
    }
    pane.replaceChildren(...top, loading);
    function failed(e) {
      if (signal.aborted) return;
      if (!loading.isConnected) { error(e); return; }
      loading.textContent = message(e);
      const retry = button([ErrorCode.DENIED, ErrorCode.CANCELED].includes(e.code) ? 'Admin login' : 'Try again', load);
      retry.slot = 'actions';
      loading.append(retry);
    }
    if (initialError) {
      tab.resume = load;
      failed(initialError);
      initialError = null;
      return;
    }
    read(ref.device, 'browse', { ...params(), page: state.page, level: details ? 'structure' : 'rows' }, msg => {
      if (signal.aborted) return;
      if (msg.shape) {
        shape = msg.shape;
        if (details) {
          const bar = box('bar');
          bar.append(button('Data', () => workspace.add('rows', ref)), icon('refresh-cw', 'Reload', load));
          pane.replaceChildren(...top, bar, structure(shape));
        }
      }
      if (msg.columns) result = msg.result;
      if (msg.row) rows.push({ data: msg.row, values: new Map(), originals: new Map() });
      if ('page' in msg) { loading.remove(); render(msg.more); }
    }, signal).catch(failed);
  }
  tab.close = () => {
    saveController?.abort();
    abort?.abort();
  };
  load();
}
