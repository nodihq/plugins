import { connect, ErrorCode } from '/sdk/nodi.js';
import { between, calendar, compare, identifier, updateReminder } from './model.js';
import { createStore, failureMessage } from './store.js';
import { createEditor } from './editor.js';
import { enableMoves } from './move.js';
import { refreshEachMinute } from './refresh.js';

const nodi = await connect();
const byId = id => document.getElementById(id);
const workspace = byId('workspace');
const quickTitle = byId('new-title');
const dialog = byId('list-dialog');
const views = new Map([['today', 'Today'], ['all', 'All'], ['completed', 'Completed']]);
const store = createStore(nodi.data, scheduleRender);
const { records } = store;
const editor = createEditor(nodi, store, render, remove);
let view = 'all';
let expanded = false;
let lists = [];
let tasks = [];
let completed = [];
let frame;
let naming;

function scheduleRender() {
  // A large clear on another device can deliver hundreds of changes at once.
  if (!frame) frame = requestAnimationFrame(render);
}

function error(text, retry) {
  const notice = nodi.notices.show({
    kind: 'error', text,
    actions: retry ? [{ label: 'Try again', run() { notice.close(); retry(); } }] : [],
  });
}

function select(key) {
  if (key === view || !editor.finish()) return;
  view = key;
  expanded = false;
  render();
  byId('rows').scrollTop = 0;
}

function setText(element, text) {
  if (element.textContent !== text) element.textContent = text;
}

// Retain row controls during updates. The composer, editor and list name
// dialog stay mounted even if the current task changes groups or disappears.
function showRows(container, items, template, update) {
  const old = new Map(Array.from(container.children, row => [row.dataset.key, row]));
  const wanted = new Set(items.map(item => item.key));
  for (const [key, row] of old) {
    if (!wanted.has(key)) row.remove();
  }
  let next = container.firstElementChild;
  for (const item of items) {
    const row = old.get(item.key) ?? document.importNode(byId(template).content.firstElementChild, true);
    if (!row.dataset.key) row.dataset.key = item.key;
    if (row !== next) container.insertBefore(row, next);
    next = row.nextElementSibling;
    setText(row.querySelector('.title'), item.title);
    update(row, item);
  }
}

function showTask(row, task, day) {
  const check = row.querySelector('ui-checkbox');
  if (check.checked !== task.done) check.checked = task.done;
  const label = (task.done ? 'Reopen ' : 'Complete ') + task.title;
  if (check.getAttribute('aria-label') !== label) check.setAttribute('aria-label', label);
  const item = row.querySelector('ui-list-item');
  item.selected = task.key === editor.key;
  if (item.title !== task.title) item.title = task.title;
  const due = row.querySelector('.due');
  due.hidden = !task.date;
  if (task.date) {
    setText(due, day.label(task));
    due.classList.toggle('overdue', day.overdue(task));
    due.title = [task.date, task.time].join(' ').trim();
  }
  const source = row.querySelector('.source');
  const name = views.has(view) && records.get(task.list)?.title;
  source.hidden = !name;
  if (name) setText(source, name);
  const meta = row.querySelector('.meta');
  meta.querySelector('ui-icon').hidden = !task.notes;
  meta.hidden = !task.date && !name && !task.notes;
}

function render() {
  cancelAnimationFrame(frame);
  frame = null;
  const day = calendar();
  if (!views.has(view) && !records.has(view)) view = 'all';
  lists = [];
  tasks = [];
  const counts = new Map();
  const active = [];
  completed = [];
  for (const item of records.values()) {
    if (item.key.startsWith('list.')) lists.push(item);
    else tasks.push(item);
  }
  lists.sort(compare);
  tasks.sort(compare);
  function count(key) {
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  for (const task of tasks) {
    const today = task.date && (task.date === day.today || (!task.done && task.date < day.today));
    if (task.done) count('completed');
    else {
      count('all');
      count(task.list);
      if (today) count('today');
    }
    if (view === 'all' || view === task.list || (view === 'today' && today) || (view === 'completed' && task.done)) {
      (task.done ? completed : active).push(task);
    }
  }

  function showList(row) {
    const key = row.dataset.key;
    row.selected = view === key;
    setText(row.querySelector('[slot="end"]'), String(counts.get(key) ?? ''));
  }
  for (const row of byId('views').children) showList(row);
  showRows(byId('lists'), lists, 'list-item', (row, list) => {
    if (row.title !== list.title) row.title = list.title;
    showList(row);
  });

  const onlyCompleted = view === 'completed';
  const visible = onlyCompleted || expanded;
  setText(byId('heading'), views.get(view) ?? records.get(view).title);
  byId('list-menu').hidden = views.has(view);
  byId('add').hidden = onlyCompleted;
  byId('empty').hidden = Boolean(active.length || completed.length);
  setText(byId('empty'), onlyCompleted ? 'No completed tasks' : view === 'today' ? 'Nothing due today' : 'No tasks yet');
  byId('completed-bar').hidden = completed.length === 0;
  byId('disclosure').hidden = onlyCompleted;
  byId('disclosure').setAttribute('aria-expanded', String(visible));
  byId('arrow').name = visible ? 'chevron-down' : 'chevron-right';
  setText(byId('completed-label'), `Completed (${completed.length})`);
  setText(byId('clear'), onlyCompleted ? 'Clear completed' : 'Clear');
  byId('finished').hidden = !visible;
  editor.refresh(lists);
  const update = (row, task) => showTask(row, task, day);
  showRows(byId('active'), active, 'task-item', update);
  showRows(byId('finished'), visible ? completed : [], 'task-item', update);

  const failure = store.failures.values().next().value;
  const message = failure ? 'Changes not saved. ' + failure : store.warning();
  byId('warning').hidden = !message;
  setText(byId('warning-text'), message);
  byId('review').hidden = !counts.get('completed') || onlyCompleted;
  byId('retry').hidden = !failure;
}

function remove(items, message) {
  const deleted = [];
  for (const { key } of items) {
    const item = records.get(key);
    if (!item) continue;
    deleted.push(item);
    if (editor.key === key) editor.close();
    store.remove(key);
  }
  if (!deleted.length) return;
  render();
  function undo() {
    notice.close();
    while (deleted.length) {
      const item = deleted.at(-1);
      const problem = !records.has(item.key) && store.save(item);
      if (problem) {
        error(problem, undo);
        break;
      }
      deleted.pop();
    }
    render();
  }
  const notice = nodi.notices.show({ kind: 'done', text: message, actions: [{ label: 'Undo', run: undo }] });
}

function save(item) {
  const problem = store.save(item);
  if (problem) error(problem);
  render();
  return !problem;
}

byId('add').addEventListener('submit', event => {
  event.preventDefault();
  const title = quickTitle.value.trim();
  if (!title) return;
  const task = {
    key: 'task.' + identifier(), title, order: between(null, tasks[0]),
    list: views.has(view) ? '' : view, date: view === 'today' ? calendar().today : '',
    time: '', notes: '', done: false,
  };
  updateReminder(task);
  if (save(task)) {
    quickTitle.value = '';
    byId('rows').scrollTop = 0;
  }
  nodi.window.focus(quickTitle);
});

byId('disclosure').addEventListener('click', () => {
  expanded = !expanded;
  render();
});
byId('clear').addEventListener('click', () => {
  const current = completed.filter(task => records.get(task.key) === task);
  remove(current, 'Completed tasks cleared');
});
byId('review').addEventListener('click', () => select('completed'));
byId('retry').addEventListener('click', () => {
  store.retry();
  render();
});

function nameList(list) {
  naming = list?.key;
  dialog.heading = list ? 'Rename list' : 'New list';
  byId('save-name').textContent = list ? 'Rename' : 'Create';
  byId('name').value = list?.title ?? '';
  byId('name-field').error = '';
  dialog.showModal();
}

byId('new-list').addEventListener('click', () => nameList());
byId('cancel-name').addEventListener('click', () => dialog.close());
byId('name-form').addEventListener('submit', event => {
  event.preventDefault();
  const title = byId('name').value.trim();
  const item = naming ? records.get(naming) : { key: 'list.' + identifier(), order: between(lists.at(-1), null) };
  const problem = !title ? 'Enter a name.' : !item ? 'This list was deleted.' : store.save({ ...item, title });
  if (problem) {
    byId('name-field').error = problem;
    return;
  }
  dialog.close();
  render();
  if (!naming) select(item.key);
});

function listAction(key, action) {
  const list = records.get(key);
  if (!list) return;
  if (action === 'rename') nameList(list);
  if (action === 'delete') remove([list], 'List deleted. Tasks kept in All.');
}

byId('list-menu').addEventListener('click', event => {
  const item = event.target.closest('ui-menu-item');
  if (item) listAction(view, item.value);
});

workspace.addEventListener('click', event => {
  const row = event.target.closest('[data-key]');
  if (!row || event.target.closest('ui-checkbox')) return;
  const key = row.dataset.key;
  if (!row.matches('.task')) select(key);
  else if (records.has(key)) editor.open(records.get(key));
});

byId('rows').addEventListener('change', event => {
  const checkbox = event.target.closest('ui-checkbox');
  if (!checkbox) return;
  const task = records.get(checkbox.closest('.task').dataset.key);
  if (!task) return;
  if (task.key === editor.key && !editor.finish()) {
    checkbox.checked = task.done;
    return;
  }
  save({ ...records.get(task.key), done: checkbox.checked });
});

workspace.addEventListener('keydown', event => {
  const row = event.target.closest('[data-key]');
  const item = records.get(row?.dataset.key);
  if (!item) return;
  if (event.key === 'F2') {
    event.preventDefault();
    if (row.matches('.task')) editor.open(item);
    else nameList(item);
  }
  if (event.key === 'Delete' && !event.repeat) {
    event.preventDefault();
    if (row.matches('.task')) remove([item], 'Task deleted');
    else listAction(item.key, 'delete');
  }
});

workspace.addEventListener('contextmenu', async event => {
  const row = event.target.closest('[data-key]');
  const key = row?.dataset.key;
  if (!records.has(key)) return;
  event.preventDefault();
  const task = row.matches('.task');
  const rect = row.getBoundingClientRect();
  const keyboard = event.button !== 2;
  try {
    const action = await nodi.menu.open({
      x: keyboard ? rect.left + 12 : event.clientX,
      y: keyboard ? rect.bottom : event.clientY,
      items: [
        { id: 'rename', label: task ? 'Edit task…' : 'Rename…', shortcut: 'F2' },
        { separator: true },
        { id: 'delete', label: task ? 'Delete task' : 'Delete list', danger: true, shortcut: 'Delete' },
      ],
    });
    const item = records.get(key);
    if (!item || !action) return;
    if (!task) listAction(key, action);
    else if (action === 'delete') remove([item], 'Task deleted');
    else editor.open(item);
  } catch (err) {
    if (err.code !== ErrorCode.CANCELED) error('Couldn’t open the menu.');
  }
});

enableMoves(workspace, (row, target, side) => {
  const item = records.get(row.dataset.key);
  const destination = records.get(target.dataset.key);
  if (!item || !destination || !row.isConnected || !target.isConnected) return;
  if (side === 'into') {
    if (item.list !== destination.key) save({ ...item, list: destination.key });
    return;
  }
  const group = row.parentElement;
  if (group !== target.parentElement) return;
  const remaining = Array.from(group.children).filter(other => other !== row);
  const index = remaining.indexOf(target) + Number(side === 'after');
  if (group.children[index] === row) return;
  const before = records.get(remaining[index - 1]?.dataset.key);
  const after = records.get(remaining[index]?.dataset.key);
  if (before && after && compare(before, after) >= 0) return;
  const control = row.matches('.task') ? row.querySelector('ui-list-item') : row;
  if (save({ ...item, order: between(before, after) })) {
    nodi.window.focus(control);
    row.scrollIntoView({ block: 'nearest' });
  }
});

async function load() {
  try {
    await store.load();
  } catch (err) {
    byId('loading').textContent = 'Tasks unavailable';
    error(failureMessage(err.code), load);
    return;
  }
  byId('loading').hidden = true;
  workspace.hidden = false;
  refreshEachMinute(nodi, render);
}

await nodi.ready();
load();
