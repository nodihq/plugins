import { ErrorCode } from '/sdk/nodi.js';

const commandKey = /^command\.[0-9a-f]{32}$/;
const parameter = /\{\{([^={}\r\n]+?)(?:=([^{}\r\n]*))?\}\}/g;

export function newKey() {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return 'command.' + Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
}

export function parameters(text, previous) {
  const values = new Map();
  for (const [, name, fallback = ''] of text.matchAll(parameter)) {
    if (!values.has(name)) values.set(name, previous?.get(name) ?? fallback);
  }
  return values;
}

export function expand(text, values) {
  // A short template can repeat a long value many times. Stop before building
  // a string that cannot fit in a 1 MiB SDK call, even as plain ASCII.
  let length = text.length;
  for (const [token, name] of text.matchAll(parameter)) {
    length += values.get(name).length - token.length;
  }
  if (length > 1024 * 1024) return null;
  // The callback preserves literal dollar signs and never expands a value twice.
  return text.replace(parameter, (_, name) => values.get(name));
}

function parse(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const { name, group, text, description = '', devices } = value;
  if (![name, group, text, description].every(field => typeof field === 'string')) return null;
  if (!name.trim() || !text.trim() || text.includes('\0')) return null;
  if (!Array.isArray(devices) || !devices.every(id => typeof id === 'string' && id.length && id.length <= 128)) {
    return null;
  }
  return { name, group, text, description, devices: [...new Set(devices)] };
}

export function createLibrary(nodi, refresh) {
  const items = new Map();
  const writing = new Set();
  const pending = new Map();
  let loading = null;

  function apply(key, value) {
    const command = parse(value);
    if (command) items.set(key, command);
    else items.delete(key);
  }

  nodi.data.subscribe(({ key, value }) => {
    if (!commandKey.test(key)) return;
    loading?.add(key);
    pending.delete(key);
    apply(key, value);
    refresh();
  });

  async function load() {
    // A concurrent notification or local change wins over a pending initial read.
    loading = new Set();
    try {
      const keys = (await nodi.data.list()).filter(key => commandKey.test(key));
      for (let i = 0; i < keys.length; i += 16) {
        const changes = loading;
        await Promise.all(keys.slice(i, i + 16).map(async key => {
          const value = await nodi.data.get(key);
          if (loading === changes && !changes.has(key)) apply(key, value);
        }));
      }
    } finally {
      loading = null;
    }
  }

  // Keep editing responsive while offline. At most one pending request per
  // command, with only the newest local selection queued behind it.
  async function flush(key) {
    if (writing.has(key)) return;
    writing.add(key);
    while (pending.has(key)) {
      const value = pending.get(key);
      pending.delete(key);
      try {
        if (value) await nodi.data.set(key, value);
        else await nodi.data.remove(key);
      } catch (error) {
        if (items.get(key) !== value || pending.has(key)) continue;
        const notice = nodi.notices.show({
          kind: 'error',
          text: error.code === ErrorCode.TOO_LARGE ? 'Not enough space to save this command.'
            : value ? 'Could not save the command.' : 'Could not delete the command.',
          actions: [{ label: 'Try again', run() {
            notice.close();
            if (items.get(key) === value) save(key, value);
          } }],
        });
      }
    }
    writing.delete(key);
  }

  function save(key, value) {
    loading?.add(key);
    if (value) items.set(key, value);
    else items.delete(key);
    pending.set(key, value);
    void flush(key);
  }

  return { items, save, load };
}
