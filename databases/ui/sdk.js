import { connect, ErrorCode } from '/sdk/nodi.js';

export const nodi = await connect();
export const $ = selector => document.querySelector(selector);
export const el = (tag, text, cls) => {
  const node = document.createElement(tag);
  if (text != null) node.textContent = text;
  if (cls) node.className = cls;
  return node;
};
export const box = cls => el('div', null, cls);
export function button(text, run, variant) {
  const b = el('ui-button', text);
  if (variant) b.variant = variant;
  b.addEventListener('click', run);
  return b;
}
export function icon(name, label, run) {
  const b = button(null, run);
  b.setAttribute('icon', '');
  b.setAttribute('aria-label', label);
  b.title = label;
  const i = el('ui-icon');
  i.name = name;
  b.append(i);
  return b;
}
export function options(select, entries, value) {
  select.replaceChildren(...entries.map(([key, label]) => new Option(label, key)));
  select.value = value ?? entries[0]?.[0] ?? '';
}
for (const close of document.querySelectorAll('[data-close]')) {
  close.onclick = () => close.closest('ui-dialog').close();
}
export function message(e) {
  return ({
    [ErrorCode.DENIED]: 'Admin login required.',
    [ErrorCode.LOGIN_REQUIRED]: e.message || 'Admin login required.',
    [ErrorCode.SYSTEM_ACCESS_OFF]: 'Turn on system access on this device.',
    [ErrorCode.NOT_FOUND]: 'Databases isn’t supported on this system.',
    [ErrorCode.TIMEOUT]: 'The device didn’t respond in time.',
    [ErrorCode.UNAVAILABLE]: 'The device is offline or disconnected.',
    [ErrorCode.CANCELED]: 'Canceled.',
    [ErrorCode.BUSY]: 'The device is busy.',
    [ErrorCode.TOO_LARGE]: 'The request is too large.',
  })[e.code] || e.friendly || 'The operation failed.';
}
export function issue(text) { return Object.assign(new Error(text), { friendly: text }); }
export function error(e, retry, label = 'Try again') {
  const notice = nodi.notices.show({ kind: 'error', text: message(e), actions: retry
    ? [{ label, run() { notice.close(); retry(); } }] : [] });
}
export function ask(text, label, run) {
  const notice = nodi.notices.show({ kind: 'question', text, actions: [
    { label: 'Cancel', run: () => notice.close() },
    { label, variant: 'danger', run() { notice.close(); run(); } },
  ] });
}
export function banner(node, text, bad = true) {
  node.hidden = !text;
  node.textContent = text || '';
  node.setAttribute('variant', bad ? 'danger' : 'caution');
}

function params(device, operation, input, signal) {
  return { device, capability: 'plugin.nodihq.databases', version: 1, operation, input, signal };
}
export async function call(device, operation, input, prompt = true) {
  const out = await nodi.devices.call({ ...params(device, operation, input), prompt });
  if (out.error) throw issue(out.error);
  return out;
}

// Device streams carry newline-delimited JSON. A read may end inside a UTF-8 character or record.
export async function receive(stream, accept) {
  const decoder = new TextDecoder();
  let pending = '';
  for (;;) {
    const bytes = await stream.read();
    if (!bytes) break;
    pending += decoder.decode(bytes, { stream: true });
    let start = 0, end;
    while ((end = pending.indexOf('\n', start)) >= 0) {
      const msg = JSON.parse(pending.slice(start, end));
      if (msg.error) throw issue(msg.error);
      accept(msg);
      start = end + 1;
    }
    pending = pending.slice(start);
  }
  if (pending) throw issue('The connection closed unexpectedly.');
}
export function open(device, operation, input, signal) {
  return nodi.devices.open(params(device, operation, input, signal));
}
export async function read(device, operation, input, accept, signal) {
  const stream = await open(device, operation, input, signal);
  const close = () => stream.close();
  if (signal?.aborted) return close();
  signal?.addEventListener('abort', close, { once: true });
  try { await receive(stream, accept); }
  finally { signal?.removeEventListener('abort', close); close(); }
}
export async function send(stream, item) {
  const bytes = new TextEncoder().encode(JSON.stringify(item) + '\n');
  for (let i = 0; i < bytes.length; i += 32768) await stream.write(bytes.subarray(i, i + 32768));
}
export const source = ref => ref.file ? { file: ref.file } : { id: ref.id };
export function target(ref) {
  const request = source(ref);
  for (const key of ['catalog', 'schema', 'table']) if (ref[key] != null) request[key] = ref[key];
  return request;
}
export const devices = new Map();
export const deviceName = id => devices.get(id)?.name || id;
export function hosts() { return [...devices.values()].map(d => [d.id, d.name + (d.self ? ' (This device)' : d.online ? '' : ' (Offline)')]); }
