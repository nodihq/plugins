// A small page in memory. It has what the windows under test use, not more.
import { registerHooks } from 'node:module';
import { basename } from 'node:path';

const sources = {
  'test:sdk': `export const connect = async () => globalThis.nodi;
    export const ErrorCode = new Proxy({}, { get: (_, code) => code });`,
  'test:backend': `import { ErrorCode } from '/sdk/nodi.js';
    export default globalThis.backends[new URL(import.meta.url).searchParams.get('device')];
    export { ErrorCode };`,
};
const stubs = new Map();
// Replaces a module of the page, such as the Monaco bundle.
export const stub = (name, source) => stubs.set(name, source);

// A query on the first module carries over to all it imports, so that every
// test gets its own copy of the page.
registerHooks({
  resolve(name, context, next) {
    if (name === '/sdk/nodi.js') return { url: 'test:sdk', shortCircuit: true };
    const query = context.parentURL ? new URL(context.parentURL).search : '';
    if (name === 'nodi') return { url: 'test:backend' + query, shortCircuit: true };
    const found = next(name, context);
    return name.startsWith('.') && !found.url.includes('?') ? { ...found, url: found.url + query } : found;
  },
  load(url, context, next) {
    const { protocol, pathname } = new URL(url);
    const source = sources[protocol + pathname] ?? (protocol === 'file:' ? stubs.get(basename(pathname)) : null);
    return source == null ? next(url, context) : { format: 'module', source, shortCircuit: true };
  },
});

export class Element extends EventTarget {
  constructor(tagName) {
    super();
    Object.assign(this, { tagName, childNodes: [], parentNode: null, dataset: {}, style: {}, value: '', scrollTop: 0 });
    this.classList = { add() {}, remove() {}, toggle() {} };
  }
  get children() { return this.childNodes.filter(node => node instanceof Element); }
  get firstChild() { return this.childNodes[0] ?? null; }
  get isConnected() { return this.parentNode !== null; }
  get textContent() { return this.childNodes.map(node => node.textContent ?? node).join(''); }
  set textContent(text) { this.replaceChildren(String(text)); }
  setAttribute(name, value) { this[name] = value; }
  toggleAttribute(name, on) { this[name] = on; }
  append(...nodes) {
    for (const node of nodes) {
      node.remove?.();
      if (node instanceof Element) node.parentNode = this;
      this.childNodes.push(node);
    }
  }
  prepend(...nodes) { this.replaceChildren(...nodes, ...this.childNodes); }
  replaceChildren(...nodes) {
    for (const child of this.children) child.parentNode = null;
    this.childNodes = [];
    this.append(...nodes);
  }
  remove() {
    if (this.parentNode) this.parentNode.childNodes = this.parentNode.childNodes.filter(node => node !== this);
    this.parentNode = null;
  }
  find(test) {
    for (const child of this.children) {
      const found = test(child) ? child : child.find(test);
      if (found) return found;
    }
    return null;
  }
  querySelector(tag) { return this.find(node => node.tagName === tag); }
  createTHead() { return this.section('thead'); }
  createTBody() { return this.section('tbody'); }
  get tBodies() { return this.children.filter(node => node.tagName === 'tbody'); }
  section(tag) {
    const node = new Element(tag);
    this.append(node);
    return node;
  }
  insertRow() { return this.section('tr'); }
  click() {
    const event = new Event('click');
    this.onclick?.(event);
    this.dispatchEvent(event);
  }
  change(value) {
    this.value = value;
    this.dispatchEvent(new Event('change'));
  }
  showModal() {}
  close() { this.dispatchEvent(new Event('close')); }
  scrollTo() {}
}

// Opens an empty page. Looking up an element creates it.
export function openPage(api) {
  const known = new Map();
  const $ = selector => {
    if (!known.has(selector)) known.set(selector, new Element(selector));
    return known.get(selector);
  };
  const notices = [];
  globalThis.document = Object.assign(new EventTarget(), {
    createElement: tag => new Element(tag), getElementById: id => $('#' + id),
    querySelector: $, querySelectorAll: () => [], hasFocus: () => false,
  });
  globalThis.window = new EventTarget();
  globalThis.setInterval = () => 0;
  globalThis.nodi = {
    ready: async () => {},
    notices: {
      show(notice) {
        const shown = { ...notice, open: true };
        notices.push(shown);
        return { close() { shown.open = false; } };
      },
    },
    ...api,
    window: {
      focus() {}, onClose() {}, subscribe() {}, setTitle: async () => {}, setSession: async () => {}, ...api.window,
    },
  };
  return {
    $, notices,
    // Presses a button of the notice that is open.
    answer(label) { notices.findLast(n => n.open).actions.find(a => a.label === label).run(); },
  };
}

export async function until(test, what) {
  for (const end = Date.now() + 10000; Date.now() < end;) {
    if (test()) return;
    await new Promise(resolve => setImmediate(resolve));
  }
  throw new Error('nothing happened: ' + what);
}

// One side of a two-way call. The test reads `sent` and puts JSON lines or null, the end, in `push`.
export function connection() {
  const waiting = [], ready = [];
  let closed = false;
  const text = new TextDecoder();
  const c = {
    output: {}, sent: '', ended: false,
    push(item) {
      const chunk = item && new TextEncoder().encode(JSON.stringify(item) + '\n');
      if (waiting.length) waiting.shift()(chunk);
      else ready.push(chunk);
    },
    read: () => ready.length ? Promise.resolve(ready.shift())
      : closed ? Promise.resolve(null) : new Promise(resolve => waiting.push(resolve)),
    async write(bytes) { c.sent += text.decode(bytes); },
    async end() { c.ended = true; },
    close() {
      closed = true;
      for (const resolve of waiting.splice(0)) resolve(null);
    },
  };
  return c;
}
