import nodi, { ErrorCode } from 'nodi';
import { isFolder, isSong, join, separator, validLocation } from '../shared.js';
import { cover, metadata } from './tags.js';

const encoder = new TextEncoder();
const indexKey = folder => 'music.' + folder.id;
const pageKey = (folder, generation, number) => indexKey(folder) + '.' + generation + '.' + number;
const files = (device, operation, input, call) =>
  nodi.devices.call({ device, capability: 'system.files', version: 1, operation, input }, call);

const recorder = { capability: 'plugin.nodihq.recorder', version: 1, input: {} };
async function localCaller(call) {
  const devices = await nodi.devices.list(call);
  if (!devices.some(d => d.self && d.id === call.caller.device)) throw new Error('Local windows only');
}

nodi.on('recent', async (_, call) => {
  await localCaller(call);
  return await nodi.local.get('recent', call) || {};
});

nodi.on('remember', async ({ device, output, session, previous, clear }, call) => {
  await localCaller(call);
  // An older window ending playback must not erase a newer window's session.
  if (previous !== undefined) {
    const last = await nodi.local.get('recent', call);
    if (last?.device !== device || last.output !== output || (last.session || '') !== previous) return {};
  }
  if (clear) await nodi.local.remove('recent', call);
  else await nodi.local.set('recent', { device, output, ...(session && { session }) }, call);
  return {};
});

nodi.on('outputs', async (target, call) => {
  try {
    const { outputs } = await nodi.devices.call({ ...recorder, ...target, operation: 'devices' }, call);
    return { outputs };
  } catch (error) {
    return { error: error.code || ErrorCode.FAILED };
  }
});

nodi.on('watch', async ({ device }, call) => {
  let connection;
  try {
    connection = await nodi.devices.open({ ...recorder, device, operation: 'watch' }, call);
  } catch (error) {
    if (error.code !== ErrorCode.SYSTEM_ACCESS_OFF) throw error;
    return call.write(encoder.encode(JSON.stringify({ error: error.code }) + '\n'));
  }
  try {
    for (let bytes; (bytes = await connection.read()); ) await call.write(bytes);
  } finally {
    await connection.close();
  }
});

async function current(folder, call) {
  if (!isFolder(folder)) throw new Error('Invalid folder');
  const head = await nodi.local.get(indexKey(folder), call);
  return head?.path === folder.path && head.device === folder.device ? head : null;
}

nodi.on('page', async ({ folder, page, generation }, call) => {
  const head = await current(folder, call);
  if (!head) return { rows: [], pages: 0 };
  if (generation && generation !== head.generation) return { changed: true };
  const rows = page < head.pages ? await nodi.local.get(pageKey(folder, head.generation, page), call) : [];
  if (!rows) return { changed: true };
  return { rows, pages: head.pages, generation: head.generation };
});

nodi.on('tags', async (file, call) => {
  if (!isSong(file)) throw new Error('Invalid song');
  const { info } = await files(file.device, 'stat', { path: file.path }, call);
  return metadata({ device: file.device, path: file.path, size: info.size, time: info.time }, call);
});

nodi.on('cover', (file, call) => {
  if (!isSong(file)) throw new Error('Invalid song');
  return cover(file, call);
});

// Keep only a few directory pages, even on a deeply nested device.
async function* walk(folder, call) {
  const stack = [{ path: folder.path }];
  while (stack.length) {
    const cursor = stack.at(-1);
    if (!cursor.entries) {
      const { path, after } = cursor;
      const page = await files(folder.device, 'list', { path, ...(after && { after }), limit: 128 }, call);
      cursor.entries = page.entries;
      cursor.more = page.more && page.entries.length;
      cursor.index = 0;
    }
    while (cursor.index < cursor.entries.length) {
      const entry = cursor.entries[cursor.index++];
      cursor.after = entry.name;
      if (typeof entry.name !== 'string' || !entry.name || entry.name.includes(separator(cursor.path))) continue;
      const path = join(cursor.path, entry.name);
      const file = { device: folder.device, path };
      if (!validLocation(file)) continue;
      if (entry.kind === 'dir') {
        stack.push({ path });
        if (stack.length > 4) delete stack.at(-5).entries;
        break;
      }
      if (entry.kind !== 'file') continue;
      if (isSong(file)) yield { ...file, size: entry.size, time: entry.time };
      else if (/^(cover|folder|front)\.jpg$/i.test(entry.name)) yield { ...file, image: true };
    }
    if (stack.at(-1) === cursor) {
      if (!cursor.more) stack.pop();
      else delete cursor.entries;
    }
  }
}

// Compare path segments in Unicode scalar order (UTF-8 order). A separator
// sorts ahead of any filename byte because the walk is depth first.
function before(a, b) {
  const sep = separator(a);
  for (let i = 0; i < a.length && i < b.length; i++) {
    const x = a.codePointAt(i), y = b.codePointAt(i);
    if (x !== y) return a[i] === sep || (b[i] !== sep && x < y);
    if (x > 65535) i++;
  }
  return a.length < b.length;
}

async function* previous(folder, head, call) {
  if (!head) return;
  for (let i = 0; i < head.pages; i++) {
    const rows = await nodi.local.get(pageKey(folder, head.generation, i), call);
    for (const row of rows || []) yield row;
  }
}

async function scan(folder, call, report) {
  const old = await current(folder, call);
  const existing = previous(folder, old, call);
  let prior = (await existing.next()).value;
  const generation = Date.now().toString(36) + Math.random().toString(36).slice(2);
  let pages = 0, rows = [], bytes = 0, count = 0, last = 0, skipped;
  async function flush() {
    if (!rows.length) return;
    await nodi.local.set(pageKey(folder, generation, pages++), rows, call);
    rows = [];
    bytes = 0;
  }

  for await (const file of walk(folder, call)) {
    if (call.signal.aborted) return;
    while (prior && before(prior.path, file.path)) prior = (await existing.next()).value;
    let row = file;
    if (!file.image) {
      if (prior?.path === file.path && prior.size === file.size && prior.time === file.time) {
        row = prior;
      } else {
        try {
          row = await metadata(file, call);
        } catch (error) {
          if (![ErrorCode.NOT_FOUND, ErrorCode.FAILED, ErrorCode.INVALID_INPUT].includes(error.code)) throw error;
          skipped = error.code;
          continue;
        }
      }
      count++;
      if (Date.now() - last >= 200) {
        await report({ count });
        last = Date.now();
      }
    }
    const n = encoder.encode(JSON.stringify(row)).length + 1;
    if (bytes + n > 384 * 1024 || rows.length >= 128) await flush();
    rows.push(row);
    bytes += n;
  }
  await flush();
  // Publish only after the last page. Cancellation leaves the old snapshot intact.
  await nodi.local.set(indexKey(folder), {
    device: folder.device, path: folder.path, pages, generation,
  }, call);
  await report({ count, done: true, skipped });
}

// Reclaim pages left by interrupted scans. Never evict another folder's snapshot.
async function clean(folder, call) {
  const head = await current(folder, call);
  const prefix = indexKey(folder) + '.';
  for (const key of await nodi.local.list(call)) {
    if (key.startsWith(prefix) && !key.startsWith(prefix + head?.generation + '.')) {
      await nodi.local.remove(key, call);
    }
  }
}

let scanning = false;
nodi.on('forget', async (folder, call) => {
  if (scanning) return {};
  scanning = true;
  try {
    if (await current(folder, call)) {
      await nodi.local.remove(indexKey(folder), call);
      await clean(folder, call);
    }
    return {};
  } finally {
    scanning = false;
  }
});

nodi.on('scan', async ({ folders }, call) => {
  if (scanning) return call.write(encoder.encode(JSON.stringify({ error: ErrorCode.BUSY }) + '\n'));
  if (!folders.every(isFolder)) throw new Error('Invalid folders');
  scanning = true;
  try {
    for (const folder of folders) {
      const report = event => call.write(encoder.encode(JSON.stringify({ id: folder.id, ...event }) + '\n'));
      try {
        await report({ count: 0 });
        await clean(folder, call);
        await scan(folder, call, report);
        await clean(folder, call);
      } catch (error) {
        if (call.signal.aborted || error.code === ErrorCode.LOGIN_REQUIRED) throw error;
        await report({ error: error.code || ErrorCode.FAILED });
      }
    }
  } finally {
    scanning = false;
  }
});
