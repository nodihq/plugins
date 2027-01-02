import { ErrorCode } from '/sdk/nodi.js';
import {
  $, address, bytes, call, date, deviceName, devices, el, errorBar,
  files, join, online, pages, showPlace, usable,
} from './api.js';

function parent(path) {
  const sep = path.startsWith('/') ? '/' : '\\';
  const root = sep === '/' ? 1 : 3;
  return path.slice(0, Math.max(root, path.lastIndexOf(sep)));
}

function browser(id) {
  const list = el('ui-list', null, { compact: '' });
  $(id).replaceChildren(list);
  $(id).scrollTop = 0;
  return list;
}

function entry(list, item, action) {
  const dir = item.kind === 'dir';
  const row = el('ui-list-item', item.name, { interactive: '', title: item.name });
  row.append(el('ui-icon', null, { name: dir ? 'folder' : 'file', slot: 'icon' }));
  row.onclick = event => {
    if (event.target === row) action();
  };
  list.append(row);
  return row;
}

let picking = 0;
let chosen;

async function navigate(path) {
  const device = $('device').value;
  const ticket = ++picking;
  const current = () => ticket === picking && $('picker').open;
  chosen = null;
  $('use').disabled = true;
  $('path').value = path;
  $('up').disabled = true;
  errorBar('pick-error');
  const list = browser('folders');
  list.textContent = 'Loading…';
  try {
    const out = await files(device, 'stat', { path });
    if (!current()) return;
    if (out.info.kind !== 'dir' || typeof out.path !== 'string') {
      throw { userMessage: 'Choose a folder with a readable name.' };
    }
    const folder = out.path;
    $('path').value = folder;
    $('up').disabled = parent(folder) === folder;
    $('up').onclick = () => navigate(parent(folder));
    list.replaceChildren();
    await pages(device, folder, current, items => {
      for (const item of items) {
        if (item.kind === 'dir' && usable(item.name, folder)) {
          entry(list, item, () => navigate(join(folder, item.name)));
        }
      }
    });
    if (!current()) return;
    if (!list.childElementCount) list.append(el('ui-empty', 'No subfolders'));
    chosen = { device, path: folder };
    $('use').disabled = $('path').value !== folder;
  } catch (error) {
    if (!current()) return;
    list.replaceChildren();
    errorBar('pick-error', error, () => navigate(path));
  }
}

$('path').oninput = () => { $('use').disabled = !chosen || chosen.path !== $('path').value; };
$('path').onkeydown = event => { if (event.key === 'Enter') navigate($('path').value); };
$('go').onclick = () => navigate($('path').value);
$('home').onclick = () => navigate('');
$('device').onchange = () => navigate('');

export function pick(title, initial, done, fixedDevice = '') {
  $('picker').heading = title;
  const select = $('device');
  select.replaceChildren();
  for (const d of devices.values()) {
    if (fixedDevice && fixedDevice !== d.id) continue;
    const option = new Option(d.name + (d.self ? ' (This device)' : d.online ? '' : ' (Offline)'), d.id);
    option.disabled = !online(d);
    select.append(option);
  }
  select.disabled = Boolean(fixedDevice);
  const self = [...devices.values()].find(d => d.self)?.id;
  select.value = fixedDevice || initial?.device || self;
  $('use').onclick = () => {
    if (!chosen || chosen.path !== $('path').value) return;
    $('picker').close();
    done(chosen);
  };
  $('picker').showModal();
  navigate(initial?.path || '');
}

function versionTime(name) {
  const parts = /^(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)\.(\d{3})\d{6}Z$/.exec(name);
  if (!parts) return null;
  const [, year, month, day, h, m, s, ms] = parts;
  const iso = year+'-'+month+'-'+day+'T'+h+':'+m+':'+s+'.'+ms+'Z';
  const value = Date.parse(iso);
  return Number.isFinite(value) && new Date(value).toISOString() === iso ? value : null;
}

let restore;
let listing = 0;

function updateSelection() {
  const n = restore.selected.size;
  $('selected').textContent = n + ' selected';
  $('copy').disabled = !n || !restore.to || restore.busy;
}

async function loadVersions(state) {
  const { device, path } = state.task.to;
  const current = () => restore === state && $('recovery').open;
  const versions = [];
  try {
    await pages(device, join(path, '.nodi-versions'), current, items => {
      for (const item of items) {
        if (item.kind === 'dir' && typeof item.name === 'string' && versionTime(item.name) != null) {
          versions.push(item.name);
        }
      }
    });
    if (!current()) return;
    for (const name of versions.sort().reverse()) {
      $('version').append(new Option(date(versionTime(name)), name));
    }
  } catch (error) {
    if (current() && error.code !== ErrorCode.NOT_FOUND) {
      errorBar('restore-error', error, () => { errorBar('restore-error'); loadVersions(state); });
    }
  }
}

async function browse(rel) {
  const state = restore;
  const { device, path } = state.task.to;
  const version = $('version').value;
  const base = version ? join(path, '.nodi-versions/' + version) : path;
  const folder = rel ? join(base, rel) : base;
  const ticket = ++listing;
  const current = () => ticket === listing && $('recovery').open;
  $('location').textContent = folder;
  $('back').disabled = !rel;
  $('back').onclick = () => browse(rel.split('/').slice(0, -1).join('/'));
  const list = browser('entries');
  errorBar('restore-error');
  try {
    await pages(device, folder, current, items => {
      for (const item of items) {
        if (!['dir', 'file'].includes(item.kind) || !usable(item.name, folder)) continue;
        const key = rel ? rel + '/' + item.name : item.name;
        const check = el('ui-checkbox', null, { slot: 'end', 'aria-label': 'Select ' + item.name });
        const row = entry(list, item, () => {
          if (item.kind === 'dir') browse(key);
          else if (!check.disabled) {
            check.checked = !check.checked;
            check.onchange();
          }
        });
        if (item.kind === 'file') row.append(el('small', bytes(item.size), { slot: 'end' }));
        check.disabled = [...state.selected].some(name => key.startsWith(name + '/'));
        check.checked = check.disabled || state.selected.has(key);
        check.onchange = () => {
          if (check.checked) {
            for (const name of state.selected) {
              if (name.startsWith(key + '/')) state.selected.delete(name);
            }
            state.selected.add(key);
          } else state.selected.delete(key);
          updateSelection();
        };
        row.append(check);
      }
    });
    if (current() && !list.childElementCount) list.append(el('ui-empty', 'No files here'));
  } catch (error) {
    if (current()) errorBar('restore-error', error, () => browse(rel));
  }
}

$('version').onchange = () => {
  restore.selected.clear();
  updateSelection();
  browse('');
};

$('choose-destination').onclick = () => pick('Restore to', restore.to, place => {
  restore.to = place;
  showPlace('destination', place);
  updateSelection();
});

export function openRestore(task, refreshed) {
  restore = { task, to: null, selected: new Set(), busy: false };
  const state = restore;
  $('version').replaceChildren(new Option('Current files · ' + deviceName(task.to.device), ''));
  $('version').value = '';
  $('collision').value = 'rename';
  showPlace('destination', null);
  updateSelection();
  $('recovery').showModal();
  browse('');
  $('copy').onclick = async () => {
    state.busy = true;
    updateSelection();
    try {
      await call(task.to.device, 'restore', {
        ...address(task),
        selection: {
          version: $('version').value, paths: [...state.selected], to: state.to,
          replace: $('collision').value === 'replace',
        },
      });
      if (restore === state) $('recovery').close();
      refreshed();
    } catch (error) {
      if (restore === state) {
        state.busy = false;
        updateSelection();
        errorBar('restore-error', error);
      }
    }
  };
  loadVersions(state);
}
