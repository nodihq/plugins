import nodi from 'nodi';
import { join } from './model.js';

function absolute(path, home, windows) {
  if (windows) path = path.replaceAll('/', '\\');
  const sep = windows ? '\\' : '/';
  const root = windows ? /^[a-z]:\\/i : /^\//;
  if (!root.test(path) && (!home || typeof home !== 'string' || path.startsWith(sep) ||
      (path.startsWith('~') && path !== '~' && !path.startsWith('~' + sep)))) {
    throw new Error('Enter a full path on this device.');
  }
  if (path === '~') path = home;
  if (path.startsWith('~' + sep)) path = join(home, path.slice(2));
  if (!root.test(path)) path = join(home, path);
  const base = path.match(root)?.[0];
  const parts = path.slice(base?.length).split(sep).filter(p => p && p !== '.');
  if (!base || parts.some(p => p === '..' || (windows && /[:]|[ .]$/.test(p))))
    throw new Error('Choose a full path without parent references.');
  return { base, parts, path: base + parts.join(sep), windows };
}

function sameOrInside(source, target) {
  const a = source.toLowerCase().normalize('NFC');
  const b = target.toLowerCase().normalize('NFC');
  return b === a || b.startsWith(join(a, ''));
}

export async function copy(step, job, call) {
  const { from, to, replace } = step;
  let copied = 0;
  let skipped = 0;
  let bytes = 0;

  function files(device, operation, input) {
    job.check();
    return nodi.devices.call({ device, capability: 'system.files', version: 1, operation, input }, call);
  }

  async function* entries(device, path) {
    let after;
    do {
      const page = await files(device, 'list', after ? { path, after } : { path });
      for (const entry of page.entries) yield entry;
      after = page.more && page.entries.at(-1)?.name;
    } while (after);
  }

  // stat follows links. Inspect each path component before traversing it.
  async function lookup(device, parent, name, windows) {
    for await (const entry of entries(device, parent)) {
      if (entry.name === name || (windows && typeof entry.name === 'string' &&
          entry.name.toLowerCase() === name.toLowerCase())) return entry;
    }
  }

  async function resolve(side) {
    const { home, roots } = await files(side.device, 'roots', {});
    const path = absolute(side.path, home, !roots.includes('/'));
    let parent = path.base;
    let entry = { kind: 'dir', name: '' };
    for (const name of path.parts) {
      entry = await lookup(side.device, parent, name, path.windows);
      if (!entry) throw new Error('File or folder not found. Check ' + side.path + '.');
      if (entry.kind === 'link' || entry.kind === 'other') break;
      parent = join(parent, entry.name);
    }
    return { ...path, entry };
  }

  function skip(path, reason) {
    skipped++;
    job.append('Skipped ' + path + ' (' + reason + ')\n');
  }

  async function transfer(source, target) {
    job.check();
    const reader = await nodi.files.read({ device: from.device, path: source }, call);
    job.cancel = () => reader.close();
    try {
      job.check();
      const writer = await nodi.files.write({ device: to.device, path: target, replace }, call);
      for (;;) {
        job.check();
        const data = await reader.read();
        job.check();
        if (data === null) break;
        await writer.write(data);
        bytes += data.byteLength;
        job.progress = copied + ' copied · ' + bytes + ' bytes';
      }
      // Only close a complete writer. Ending the timer call cancels unfinished writes.
      job.check();
      await writer.close();
      copied++;
    } finally {
      reader.close();
      job.cancel = null;
    }
  }

  const source = await resolve(from);
  const dest = await resolve(to);
  if (dest.entry.kind !== 'dir') throw new Error('Choose a destination folder without links.');
  if (!source.parts.length) throw new Error('Choose a file or folder inside the drive.');
  const sameDevice = from.device === to.device;

  // Read an existing destination directory once. Looking up each file by
  // stat alone would miss dangling links and follow live ones.
  async function directory(path) {
    const names = new Map();
    for await (const entry of entries(to.device, path)) {
      if (typeof entry.name === 'string') names.set(key(entry.name), entry.kind);
    }
    return names;
  }

  const key = name => dest.windows ? name.toLowerCase() : name;

  async function visit(entry, path, parent, names) {
    job.check();
    if (entry.kind !== 'dir' && entry.kind !== 'file') return skip(path, entry.kind === 'link' ? 'link' : 'special file');
    const name = entry.name;
    if (typeof name !== 'string' || !name || name === '.' || name === '..' || name.includes('/') ||
        (dest.windows && /[\\:]|[ .]$/.test(name))) return skip(path, 'unsupported name');
    const target = join(parent, name);
    if (sameDevice && sameOrInside(source.path, target)) throw new Error('Cannot copy an item into itself.');
    const existing = names.get(key(name));
    if (existing === 'link' || existing === 'other') return skip(target, 'link or special file');
    if (existing && existing !== entry.kind) return skip(target, 'different kind');
    if (dest.windows) names.set(key(name), entry.kind);
    if (entry.kind === 'file') {
      if (existing && !replace) return skip(target, 'already exists');
      await transfer(path, target);
      return;
    }
    if (!existing) await files(to.device, 'mkdir', { path: target });
    const children = existing ? await directory(target) : new Map();
    for await (const child of entries(from.device, path)) {
      if (typeof child.name !== 'string' || child.name.includes('/') || child.name === '.' || child.name === '..' ||
          (source.windows && child.name.includes('\\'))) {
        skip(path, 'unsupported name');
        continue;
      }
      await visit(child, join(path, child.name), target, children);
    }
  }

  await visit(source.entry, source.path, dest.path, await directory(dest.path));
  job.append(copied + ' copied · ' + skipped + ' skipped · ' + bytes + ' bytes');
}
