import { ErrorCode } from '/sdk/nodi.js';
import { parseRecord } from './model.js';

const encoder = new TextEncoder();
const bytes = value => encoder.encode(JSON.stringify(value)).length;
const maxBytes = 4 * 1024 * 1024;
const maxItemBytes = 256 * 1024;
const maxKeys = 4000;
const retention = 90 * 24 * 60 * 60 * 1000;
const storageFull = 'Storage is full. Clear completed tasks or shorten notes.';

export function failureMessage(code) {
  switch (code) {
    case ErrorCode.TOO_LARGE:
      return 'Storage limit reached. Clear completed tasks. Deleted keys count toward 8,000 records for 90 days.';
    case ErrorCode.UNAVAILABLE:
    case ErrorCode.TIMEOUT:
      return 'Can’t reach Nodi. Check your connection.';
    case ErrorCode.DENIED:
      return 'Nodi denied access to task data.';
    default:
      return 'Couldn’t sync tasks.';
  }
}

export function createStore(data, onChange) {
  const records = new Map();
  const sizes = new Map();
  // Nodi exposes only live keys. Remember deletions seen in this window.
  const removed = new Map();
  const pending = new Map();
  const writing = new Set();
  const failures = new Map();
  let total = 0;
  let loading = true;
  const incoming = new Map();

  function apply(key, value) {
    total -= sizes.get(key) ?? 0;
    if (value === undefined) {
      sizes.delete(key);
      removed.set(key, Date.now());
      records.delete(key);
      return;
    }
    removed.delete(key);
    const size = bytes(value);
    sizes.set(key, size);
    total += size;
    const record = parseRecord(key, value);
    if (record) records.set(key, record);
    else records.delete(key);
  }

  data.subscribe(({ key, value }) => {
    if (loading) {
      incoming.set(key, value);
    } else if (pending.has(key)) {
      pending.get(key).changedElsewhere = true;
    } else {
      apply(key, value);
      onChange();
    }
  });

  async function load() {
    const keys = await data.list();
    const initial = new Map();
    for (let i = 0; i < keys.length; i += 24) {
      const batch = keys.slice(i, i + 24);
      const values = await Promise.all(batch.map(key => data.get(key)));
      batch.forEach((key, index) => initial.set(key, values[index]));
    }
    for (const [key, value] of incoming) initial.set(key, value);
    incoming.clear();
    for (const [key, value] of initial) apply(key, value);
    loading = false;
  }

  // Keep the latest edit per key while a write is in flight. Large clears and
  // undo operations share the same bounded queue, even when offline.
  function flush() {
    for (const [key, edit] of pending) {
      if (writing.size >= 16) break;
      if (writing.has(key) || failures.has(key)) continue;
      writing.add(key);
      persist(key, edit);
    }
  }

  async function persist(key, edit) {
    try {
      if (edit.value === undefined) await data.remove(key);
      else await data.set(key, edit.value);
      if (pending.get(key) === edit) {
        // A concurrent write may have won while we waited for persistence.
        if (edit.changedElsewhere) {
          const latest = await data.get(key);
          if (pending.get(key) === edit) {
            apply(key, latest);
            onChange();
          }
        }
        if (pending.get(key) === edit) pending.delete(key);
      }
    } catch (error) {
      if (pending.get(key) === edit) {
        failures.set(key, failureMessage(error.code));
        onChange();
      }
    } finally {
      writing.delete(key);
      flush();
    }
  }

  function write(key, value) {
    apply(key, value);
    pending.set(key, { value });
    failures.delete(key);
    flush();
  }

  function save({ key, ...value }) {
    const size = bytes(value);
    if (size > maxItemBytes) return 'This item exceeds 256 KiB. Shorten the text.';
    if (!parseRecord(key, value)) return 'Check the title and due date.';
    const oldSize = sizes.get(key) ?? 0;
    if ((!oldSize && sizes.size >= maxKeys) || (size > oldSize && total - oldSize + size > maxBytes)) {
      return storageFull;
    }
    write(key, value);
    return '';
  }

  function warning() {
    for (const [key, when] of removed) {
      if (when + retention <= Date.now()) removed.delete(key);
    }
    if (sizes.size + removed.size >= 7200) {
      return 'Near the 8,000-record limit. Deleted keys count for 90 days.';
    }
    if (sizes.size >= 3600 || total >= 0.9 * maxBytes) {
      return 'Storage nearly full. Clear completed tasks to free space.';
    }
    return '';
  }

  return {
    records, load, save, warning, failures,
    remove: key => write(key, undefined),
    retry() {
      failures.clear();
      flush();
    },
  };
}
