import {nodi, ErrorCode, call, describe, notice, field, box, input, select, button, check, icon, modal, el, $} from './controls.js';
import {environment, sensitive, uid, validID, validRequest, publicRequest} from './model.js';

const encoder = new TextEncoder();
const tables = {req: new Map(), group: new Map(), env: new Map()};
export const {req: requests, group: groups, env: environments} = tables;
const sorted = map => [...map.values()].sort((a, b) => a.name.localeCompare(b.name));
export const entries = map => sorted(map).map(({id, name}) => [id, name]);

function readRecord(key, value) {
  const [type, id, extra] = key.split('.');
  if (extra != null || !validID(id) || !Object.hasOwn(tables, type)) return;
  const table = tables[type];
  if (value?.id !== id || typeof value.name !== 'string' || !value.name.trim() ||
      (type === 'req' && !validRequest(value)) || (type === 'env' && !environment(value))) {
    table.delete(id);
    return;
  }
  if (type === 'group') table.set(id, {id, name: value.name});
  if (type === 'req') table.set(id, publicRequest(value));
  if (type === 'env') table.set(id, {id, name: value.name,
    vars: value.vars.map(({id, name, secret, value}) => ({id, name, secret, value}))});
}

export async function loadLibrary(refresh) {
  const changes = new Map();
  let loading = true;
  nodi.data.subscribe(({key, value}) => {
    if (loading) changes.set(key, value);
    else { readRecord(key, value); refresh(); }
  });
  const keys = await nodi.data.list();
  for (let i = 0; i < keys.length; i += 16) {
    await Promise.all(keys.slice(i, i + 16).map(async key => readRecord(key, await nodi.data.get(key))));
  }
  for (const [key, value] of changes) readRecord(key, value);
  loading = false;
  refresh();
}

function sizeCheck(record) {
  if (encoder.encode(JSON.stringify(record)).length > 256 * 1024) {
    throw Error('Too large to save. Each request or environment can use up to 256 KB.');
  }
}

async function persist(type, value) {
  const key = type + '.' + value.id;
  try {
    await nodi.data.set(key, value);
    readRecord(key, value);
  } catch (e) {
    if (e.code === ErrorCode.TOO_LARGE) throw Error('Shared storage is full. Remove saved items to free space (1 MB, 1,000 keys).');
    throw e;
  }
}

export function groupDialog(group, refresh) {
  const name = input('Group name', group?.name || '', () => {});
  modal(group ? 'Rename group' : 'New group', [name], group ? 'Rename' : 'Create', async () => {
    if (!name.value.trim()) throw Error('Enter a group name.');
    await persist('group', {id: group?.id || uid(), name: name.value.trim()});
    refresh();
  });
}

export function saveRequest(tab, device, refresh) {
  const r = tab.request;
  const name = input('Name', r.name || r.url.split(/[?#]/)[0], () => {});
  const group = select('Group', [['', 'Ungrouped'], ...entries(groups)], groups.has(r.group) ? r.group : '', () => {});
  const newGroup = input('New group name', '', () => {});
  newGroup.hidden = true;
  const add = icon('folder-plus', 'New group', () => {
    newGroup.hidden = !newGroup.hidden;
    group.disabled = !newGroup.hidden;
    if (!newGroup.hidden) nodi.window.focus(newGroup);
  });
  modal('Save request', [field('Name', name), field('Group', box('line', group, add)), newGroup], 'Save', async () => {
    if (!name.value.trim()) throw Error('Enter a request name.');
    if (/^https?:\/\/[^/?#]*@/i.test(r.url.trim())) throw Error('Move credentials from the URL to Auth.');
    const record = publicRequest(r);
    const created = !newGroup.hidden && {id: uid(), name: newGroup.value.trim()};
    if (created && !created.name) throw Error('Enter a group name.');
    record.name = name.value.trim();
    record.group = created ? created.id : group.value;
    const keep = [], set = {};
    function privateValue(key, source, dest) {
      if (source.value) set[key] = source.value;
      dest.local = !!(source.value || source.local);
      if (dest.local) keep.push(key);
    }
    if (r.auth.type !== 'none') privateValue(r.auth.type, r.auth, record.auth);
    r.headers.forEach((h, i) => {
      if (sensitive(h.name)) privateValue(h.id, h, record.headers[i]);
    });
    sizeCheck(record);
    const previous = requests.get(r.id);
    if (keep.length || previous?.auth.local || previous?.headers.some(h => h.local)) {
      await call(device, 'store', {scope: 'req.' + r.id, keep, set});
    }
    if (created) await persist('group', created);
    await persist('req', record);
    tab.request = record;
    tab.dirty = false;
    refresh();
  });
}

export function editEnvironment(current, device, present, refresh) {
  const e = current ? structuredClone(current) : {id: uid(), name: '', vars: []};
  const name = input('Environment name', e.name, () => {});
  const rows = box('stack');
  function draw() {
    rows.replaceChildren();
    for (const v of e.vars) {
      const key = input('Name', v.name, value => { v.name = value; });
      const val = input(v.secret && present?.[v.id] ? 'Stored on this device' : 'Value',
        v.value, value => { v.value = value; }, v.secret ? 'password' : 'text');
      const secret = check('Secret', v.secret, enabled => {
        if (v.secret) { v.value = ''; val.value = ''; v.id = uid(); }
        v.secret = enabled;
        val.type = enabled ? 'password' : 'text';
        val.placeholder = 'Value';
      });
      rows.append(box('pair', key, val, secret, icon('x', 'Remove variable', () => {
        e.vars.splice(e.vars.indexOf(v), 1);
        draw();
      })));
    }
  }
  draw();
  const add = button('Add variable', () => {
    e.vars.push({id: uid(), name: '', value: '', secret: false});
    draw();
    nodi.window.focus(rows.lastChild.querySelector('ui-input'));
  });
  const actions = box('line', add);
  if (current) actions.append(button('Delete environment', async () => {
    try {
      await remove('env', e.id, device);
      $('dialog').close();
      refresh('');
    } catch (error) {
      $('dialog-error').hidden = false;
      $('dialog-error').textContent = describe(error);
    }
  }, {variant: 'danger'}));
  modal(current ? 'Edit environment' : 'New environment', [name, rows, actions], 'Save', async () => {
    const keep = [], set = {};
    const vars = e.vars.map(({id, name, value, secret}) => {
      if (secret) {
        keep.push(id);
        if (value) set[id] = value;
      }
      return {id, name: name.trim(), secret, value: secret ? '' : value};
    });
    const record = {id: e.id, name: name.value.trim(), vars};
    if (!environment(record)) throw Error('Name the environment and give each variable a unique name without braces.');
    sizeCheck(record);
    if (keep.length || current?.vars.some(v => v.secret)) await call(device, 'store', {scope: 'env.' + e.id, keep, set});
    await persist('env', record);
    refresh(e.id);
  });
}

async function remove(type, id, device) {
  const key = type + '.' + id;
  const item = tables[type].get(id);
  await nodi.data.remove(key);
  tables[type].delete(id);
  if (item?.auth?.local || item?.headers?.some(h => h.local) || item?.vars?.some(v => v.secret)) {
    try {
      await call(device, 'store', {scope: key, keep: [], set: {}});
    } catch {
      notice('Deleted, but its saved secrets could not be removed from this device.', 'error');
    }
  }
}

const tree = $('tree');
const requestItem = r => ({id: 'req.' + r.id, text: r.name, detail: r.method, icon: 'file-text'});
export function drawTree() {
  const saved = sorted(requests);
  const roots = sorted(groups).map(g => ({id: 'group.' + g.id, text: g.name, icon: 'folder', expandable: true}));
  roots.push(...saved.filter(r => !groups.has(r.group)).map(requestItem));
  const visible = $('library').value === 'saved';
  tree.hidden = !visible || !roots.length;
  $('no-saved').hidden = !visible || !!roots.length;
  $('history').hidden = visible;
  tree.setChildren(null, roots);
  for (const group of groups.values()) {
    tree.setChildren('group.' + group.id, saved.filter(r => r.group === group.id).map(requestItem));
  }
}

export function bindTree(open, getDevice, refresh) {
  tree.addEventListener('open', ({detail}) => {
    const r = requests.get(detail.id.split('.')[1]);
    if (r) open(structuredClone(r));
  });
  tree.addEventListener('menu', async ({detail: {id: key, x, y}}) => {
    const [type, id] = key.split('.');
    const items = type === 'group' ? [{id: 'rename', label: 'Rename…'}] : [{id: 'open', label: 'Open in new tab'}];
    items.push({id: 'remove', label: type === 'group' ? 'Ungroup requests and delete group' : 'Delete request', danger: true});
    try {
      const action = await nodi.menu.open({x, y, items});
      if (action === 'open' && requests.has(id)) open(structuredClone(requests.get(id)));
      if (action === 'rename') groupDialog(groups.get(id), refresh);
      if (action === 'remove') {
        await remove(type, id, getDevice());
        refresh();
      }
    } catch (error) { notice(describe(error), 'error'); }
  });
}

let historyRevision = 0;
export async function drawHistory(device, open, prompt = true) {
  const root = $('history');
  const revision = ++historyRevision;
  root.replaceChildren();
  if (!device || root.hidden) return;
  let before = 0;
  try {
    do {
      const page = await call(device, 'history', {before}, {prompt});
      if (revision !== historyRevision) return;
      for (const item of page.items) {
        const title = item.method + ' ' + item.url;
        const time = new Date(item.time).toLocaleString();
        const line = box('history-line', el('div', {title}, title), el('small', {}, time),
          el('div', {class: 'secondary'}, (item.status || 'Failed') + ' · ' + item.ms + ' ms'));
        const entry = el('ui-list-item', {interactive: true}, line);
        entry.onclick = () => open(item);
        root.append(entry);
      }
      before = page.before;
    } while (before);
    if (!root.childElementCount) root.append(el('ui-empty', {}, 'No requests on this device'));
  } catch (error) {
    if (revision === historyRevision) root.append(el('ui-empty', {}, describe(error),
      button([ErrorCode.DENIED, ErrorCode.CANCELED].includes(error.code) ? 'Admin login' : 'Try again', () => drawHistory(device, open), {slot: 'actions'})));
  }
}
