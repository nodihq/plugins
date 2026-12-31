import { identifier, updateReminder } from './model.js';

export function createEditor(nodi, store, render, remove) {
  const byId = id => document.getElementById(id);
  const form = byId('editor');
  const title = byId('title');
  const notes = byId('notes');
  const date = byId('date');
  const time = byId('time');
  const list = byId('list');
  const changed = byId('changed');
  const dirty = new Set();
  let original;

  function close() {
    original = null;
    form.hidden = true;
    dirty.clear();
    byId('title-field').error = '';
    changed.hidden = true;
  }

  function refresh(lists) {
    if (!original) return;
    const latest = store.records.get(original.key);
    const task = latest ?? original;
    if (!latest && !dirty.size) return close();

    if (!dirty.has('title') && title.value !== task.title) title.value = task.title;
    if (!dirty.has('notes') && notes.value !== task.notes) notes.value = task.notes;
    if (!dirty.has('date') && ![date, time].includes(document.activeElement)) {
      if (date.value !== task.date) date.value = task.date;
      if (time.value !== task.time) time.value = task.time;
    }
    time.disabled = !date.value;

    const selected = dirty.has('list') ? list.value : task.list;
    if (list.children.length !== lists.length + 1 || lists.some((item, index) => {
      const option = list.children[index + 1];
      return option.value !== item.key || option.textContent !== item.title;
    })) {
      list.replaceChildren(new Option('No list', ''), ...lists.map(item => new Option(item.title, item.key)));
    }
    list.value = store.records.has(selected) ? selected : '';

    const conflict = [...dirty].some(field => original[field] !== task[field] ||
      (field === 'date' && original.time !== task.time));
    changed.hidden = Boolean(latest) && !conflict;
    changed.textContent = latest ? 'Edited elsewhere. Saving keeps your changes.' : 'Deleted elsewhere. Save as a new task to keep your edits.';
    byId('delete-task').hidden = !latest;
    byId('save').textContent = latest ? 'Save' : 'Save as new';
  }

  function finish(explicit = false) {
    if (!original) return true;
    if (dirty.size) {
      const latest = store.records.get(original.key);
      if (!latest && !explicit) {
        nodi.window.focus(byId('save'));
        return false;
      }
      const task = latest ? { ...latest } : { ...original, key: 'task.' + identifier() };
      if (dirty.has('title')) task.title = title.value.trim();
      if (dirty.has('notes')) task.notes = notes.value;
      if (dirty.has('list')) task.list = list.value;
      if (dirty.has('date')) {
        task.date = date.value;
        task.time = task.date ? time.value : '';
      }
      if (task.date !== latest?.date || task.time !== latest?.time) updateReminder(task);
      const error = !task.title ? 'Enter a task title.' :
        !form.reportValidity() ? 'Check the task details.' : store.save(task);
      if (error) {
        byId('title-field').error = error;
        byId('title-field').scrollIntoView({ block: 'nearest' });
        return false;
      }
    }
    close();
    return true;
  }

  function open(task) {
    const same = original?.key === task.key;
    if (!finish()) return;
    if (!same) {
      original = task;
      date.value = task.date;
      time.value = task.time;
      form.hidden = false;
      form.scrollTop = 0;
    }
    render();
    if (!same) nodi.window.focus(title);
  }

  form.addEventListener('input', event => {
    const field = event.target.id;
    dirty.add(field === 'time' ? 'date' : field);
    if (field === 'date') {
      time.disabled = !date.value;
      if (!date.value) time.value = '';
    }
    byId('title-field').error = '';
  });
  list.addEventListener('change', () => dirty.add('list'));

  function dismiss(save) {
    const key = original.key;
    if (save) {
      if (!finish(true)) return;
    } else close();
    render();
    const row = document.querySelector(`[data-key="${key}"] ui-list-item`);
    nodi.window.focus(row ?? byId('heading'));
  }

  form.addEventListener('submit', event => {
    event.preventDefault();
    dismiss(true);
  });
  form.addEventListener('keydown', event => {
    if (event.key === 'Escape' && !event.isComposing) dismiss(false);
  });
  byId('cancel').addEventListener('click', () => dismiss(false));
  byId('delete-task').addEventListener('click', () => remove([original], 'Task deleted'));

  return { open, close, finish, refresh, get key() { return original?.key; } };
}
