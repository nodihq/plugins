import { link } from './reading.js';

const allowed = new Set((
  'a abbr address article aside b bdi bdo blockquote br caption cite code col colgroup ' +
  'dd del dfn div dl dt em figcaption figure footer h1 h2 h3 h4 h5 h6 header hr i img ins ' +
  'kbd li main mark nav ol p pre q rp rt ruby s samp section small span strong sub sup ' +
  'table tbody td tfoot th thead time tr u ul var wbr'
).split(' '));
const skip = new Set('script style head title link meta base iframe frame object embed form input textarea button select noscript template audio video'.split(' '));
const typography = new Set([
  'font-style', 'font-weight', 'font-variant', 'text-align', 'text-decoration-line',
  'text-transform', 'hyphens', 'vertical-align', 'list-style-type',
]);
const imageTypes = new Map(Object.entries({
  jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp',
  gif: 'image/gif', avif: 'image/avif', svg: 'image/svg+xml',
}));
const style = `
  :host { display: block; contain: layout paint style; isolation: isolate; overflow-wrap: anywhere; }
  :host > article { max-width: 39em; margin: auto; padding: 1.5em clamp(16px,5vw,56px) 3em;
    font: var(--size)/var(--leading) Georgia, "Noto Serif", serif; color: var(--text); }
  img { display: block; max-width: 100%; height: auto; margin: .6em auto; }
  img:not([src]) { width: min(100%, var(--width, 24em)); aspect-ratio: var(--ratio, 4 / 3); }
  h1, h2, h3, h4, h5, h6 { line-height: 1.28; text-wrap: balance; }
  figure, blockquote { margin-inline: 1em; }
  pre { white-space: pre-wrap; }
  table { max-width: 100%; border-collapse: collapse; }
  td, th { border: 1px solid var(--border); padding: .25em .5em; }
  mark { color: inherit; background: color-mix(in srgb, var(--caution) 25%, transparent); }
  [role=link] { color: var(--accent); text-decoration: underline; cursor: pointer; }
  [aria-disabled] { text-decoration: underline dotted; }
  ::highlight(found) { color: #211b0b; background: #ffda67; }
`;

// Resolve exclusively within the ZIP namespace. No source URL is ever
// assigned to a browser resource attribute or followed by a browser link.
export function resolve(path, ref) {
  if (!ref || typeof ref !== 'string' || /^(?:[\w+.-]+:|[\\/]{2})/i.test(ref.trim())) return null;
  try {
    const base = new URL('https://epub.invalid/');
    base.pathname = path;
    const url = new URL(ref, base);
    if (url.origin !== base.origin) return null;
    return { path: decodeURIComponent(url.pathname.slice(1)), id: decodeURIComponent(url.hash.slice(1)) };
  } catch {
    return null;
  }
}

function applyStyle(from, to, families) {
  for (const property of typography) {
    const value = from.getPropertyValue(property);
    if (/^[\w -]+$/.test(value)) to.setProperty(property, value);
  }
  const indent = from.textIndent;
  if (/^\d(?:\.\d+)?em$/.test(indent)) to.textIndent = indent;
  const name = from.fontFamily?.split(',')[0].trim().replace(/["']/g, '');
  if (families.has(name)) to.fontFamily = families.get(name);
  else if (['serif', 'sans-serif', 'monospace'].includes(name)) to.fontFamily = name;
}

async function bookStyles(sheets, inline, root, assets, signal) {
  const families = new Map();
  const rules = [];
  for (const { css, path } of sheets) {
    signal.throwIfAborted();
    // Detached constructable sheets ignore imports. Copy only the permitted
    // properties, never adopt the parsed sheet or any of its selectors.
    const sheet = new CSSStyleSheet();
    sheet.replaceSync(css);
    for (const rule of sheet.cssRules) {
      if (rule.type === CSSRule.STYLE_RULE) {
        rules.push(rule);
        continue;
      }
      if (rule.type !== CSSRule.FONT_FACE_RULE) continue;
      const name = rule.style.getPropertyValue('font-family').replace(/["']/g, '');
      const src = /url\(["']?([^'")]+)["']?\)/i.exec(rule.style.getPropertyValue('src'))?.[1];
      const file = resolve(path, src)?.path;
      const type = file?.match(/\.(woff2?|[ot]tf)$/i)?.[1].toLowerCase();
      if (!name || !type) continue;
      const bytes = await assets(file);
      if (!bytes) continue;
      signal.throwIfAborted();
      const family = families.get(name) || 'ReaderFont' + families.size;
      const data = 'url(data:font/' + type + ';base64,' + bytes.toBase64() + ')';
      try {
        const face = new FontFace(family, data, {
          weight: rule.style.fontWeight || 'normal', style: rule.style.fontStyle || 'normal',
        });
        await face.load();
        signal.throwIfAborted();
        document.fonts.add(face);
        signal.addEventListener('abort', () => document.fonts.delete(face), { once: true });
        families.set(name, family);
      } catch {
        signal.throwIfAborted();
      }
    }
  }
  for (const rule of rules) {
    if (!/^[\w#., >-]+$/.test(rule.selectorText)) continue;
    let targets;
    try { targets = root.querySelectorAll(rule.selectorText); }
    catch { continue; }
    for (const element of targets) applyStyle(rule.style, element.style, families);
  }
  for (const [from, to] of inline) applyStyle(from, to, families);
}

export function chapter(source, path, route, render) {
  // Template contents are inert, including custom elements, styles and images.
  // Rebuild from scratch so a parsed node never reaches the live document.
  const template = document.createElement('template');
  template.innerHTML = source;
  const article = document.createElement('article');
  const images = new Map();
  const inline = [];
  function copy(parent, node) {
    if (node.nodeType === Node.TEXT_NODE) {
      parent.append(node.data);
      return;
    }
    if (node.nodeType !== Node.ELEMENT_NODE || skip.has(node.localName)) return;
    const name = node.localName === 'image' ? 'img' : node.localName;
    const element = document.createElement(allowed.has(name) ? name : 'span');
    for (const attr of ['id', 'lang', 'dir', 'title', 'class', 'alt', 'colspan', 'rowspan', 'start']) {
      if (node.hasAttribute(attr)) element.setAttribute(attr, node.getAttribute(attr));
    }
    if (render && node.style && node.hasAttribute('style')) inline.push([node.style, element.style]);
    if (name === 'img') {
      const ref = node.getAttribute('src') || node.getAttribute('href') || node.getAttribute('xlink:href');
      const file = resolve(path, ref)?.path;
      const type = imageTypes.get(file?.split('.').pop().toLowerCase());
      if (file && type && render) {
        const w = Number(node.getAttribute('width'));
        const h = Number(node.getAttribute('height'));
        if (w > 0 && h > 0) element.style.setProperty('--ratio', w + ' / ' + h);
        images.set(element, { file, type });
      }
    }
    if (render && name === 'a') {
      if (!element.id) element.id = node.getAttribute('name') || '';
      const href = node.getAttribute('href');
      link(element, href, route(resolve(path, href)));
    }
    parent.append(element);
    for (const child of node.childNodes) copy(element, child);
  }
  for (const node of template.content.childNodes) copy(article, node);

  async function display(host, assets, signal, failed) {
    const root = host.attachShadow({ mode: 'open' });
    const sheet = new CSSStyleSheet();
    sheet.replaceSync(style);
    root.adoptedStyleSheets = [sheet];
    root.append(article);
    const sheets = [];
    for (const node of template.content.querySelectorAll('style,link[rel~="stylesheet"]')) {
      if (node.localName === 'style') sheets.push({ path, css: node.textContent });
      else {
        const file = resolve(path, node.getAttribute('href'))?.path;
        if (file && /\.css$/i.test(file)) {
          const bytes = await assets(file);
          if (bytes) sheets.push({ path: file, css: new TextDecoder().decode(bytes) });
        }
      }
    }
    await bookStyles(sheets, inline, root, assets, signal);
    signal.throwIfAborted();
    if (images.size) observeImages(images, assets, signal, failed);
    return root;
  }
  return { article, display };
}

// Reserve the measured space when an image leaves the viewport so releasing
// the blob does not move the reader to a different paragraph.
function observeImages(images, assets, signal, failed) {
  const pending = new Set();
  let running = 0;
  const observer = new IntersectionObserver(changes => {
    for (const { target, isIntersecting } of changes) {
      const image = images.get(target);
      image.visible = isIntersecting;
      if (image.visible && !image.loading && !image.url) pending.add(target);
      if (!image.visible) {
        pending.delete(target);
        release(target, image);
      }
    }
    drain();
  }, { rootMargin: '500px 0px' });

  function release(target, image) {
    if (!image.url) return;
    if (target.naturalWidth && target.naturalHeight) {
      target.style.setProperty('--width', target.naturalWidth + 'px');
      target.style.setProperty('--ratio', target.naturalWidth + ' / ' + target.naturalHeight);
    }
    target.removeAttribute('src');
    URL.revokeObjectURL(image.url);
    image.url = null;
  }
  function drain() {
    while (!signal.aborted && pending.size && running < 3) {
      const target = pending.values().next().value;
      pending.delete(target);
      const image = images.get(target);
      running++;
      image.loading = true;
      assets(image.file).then(bytes => {
        if (!bytes || signal.aborted || !image.visible) return;
        image.url = URL.createObjectURL(new Blob([bytes], { type: image.type }));
        target.src = image.url;
      }).catch(error => {
        if (error.code && !signal.aborted) failed(error);
      }).finally(() => {
        running--;
        image.loading = false;
        drain();
      });
    }
  }
  for (const target of images.keys()) observer.observe(target);
  signal.addEventListener('abort', () => {
    observer.disconnect();
    for (const [target, image] of images) release(target, image);
  }, { once: true });
}
