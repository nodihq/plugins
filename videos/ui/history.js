import { validPath } from './files.js';

const key = 'progress';
const limit = 200;
const encoder = new TextEncoder();

function identity({ device, path }) {
  return JSON.stringify([device, path]);
}

function read(value) {
  const records = new Map();
  if (!Array.isArray(value)) return records;
  for (const item of value.slice(0, limit)) {
    if (!item || typeof item.device !== 'string' || !item.device || !validPath(item.path)) continue;
    const { device, path, position, duration } = item;
    if (!Number.isFinite(position) || !Number.isFinite(duration) ||
        duration <= 0 || position < 0 || position > duration) continue;
    records.set(identity(item), { device, path, position, duration });
  }
  return records;
}

export function finished(record) {
  return record.position >= record.duration * 0.95;
}

export function watchHistory(nodi, onChange) {
  let records = new Map();
  let saving = false;
  let loaded = false;
  let warning;
  const pending = new Map();

  function changed(value) {
    records = read(value);
    onChange();
  }

  async function load() {
    try {
      changed(await nodi.data.get(key));
      loaded = true;
      save();
    } catch {
      const notice = nodi.notices.show({
        kind: 'error', text: 'Couldn’t load watch history.',
        actions: [{ label: 'Try again', run: () => { notice.close(); load(); } }],
      });
    }
  }

  nodi.data.subscribe(event => {
    if (event.key === key) changed(event.value);
  });

  // Coalesce updates while the panel is waiting for the previous save to sync.
  async function save() {
    if (!loaded || saving || !pending.size) return;
    saving = true;
    const updates = Array.from(pending).reverse();
    pending.clear();
    const merged = new Map(updates);
    for (const [id, record] of records) {
      if (!merged.has(id)) merged.set(id, record);
    }
    const next = [];
    let bytes = 2;
    for (const record of merged.values()) {
      bytes += encoder.encode(JSON.stringify(record)).length + 1;
      if (bytes > 256 * 1024 || next.length === limit) break;
      next.push(record);
    }
    changed(next);
    try {
      await nodi.data.set(key, next);
      warning?.close();
    } catch {
      const newer = Array.from(pending);
      pending.clear();
      for (const [id, record] of updates.reverse()) pending.set(id, record);
      for (const [id, record] of newer) enqueue(id, record);
      warning ??= nodi.notices.show({
        kind: 'error', text: 'Couldn’t save watch history.',
        actions: [{ label: 'Try again', run: save }],
        onClose: () => { warning = null; },
      });
      return;
    } finally {
      saving = false;
    }
    save();
  }

  function enqueue(id, record) {
    pending.delete(id);
    pending.set(id, record);
    if (pending.size > limit) pending.delete(pending.keys().next().value);
  }

  function remember({ device, path }, position, duration) {
    if (!Number.isFinite(duration) || duration <= 0 || !Number.isFinite(position)) return;
    const id = identity({ device, path });
    const record = { device, path, position: Math.min(duration, Math.max(0, position)), duration };
    enqueue(id, record);
    save();
  }

  return {
    load, remember,
    get(file) { return pending.get(identity(file)) ?? records.get(identity(file)); },
  };
}
