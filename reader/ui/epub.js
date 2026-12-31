import { EPUB, Reader, ZipReader, Uint8ArrayWriter, configure } from './vendor/epub.js';
import { chapter, resolve } from './chapter.js';
import { ReaderError } from './files.js';
import { position, reveal, textMap } from './reading.js';

configure({ useWebWorkers: false, useCompressionStream: true, maxWorkers: 4 });

class ArchiveReader extends Reader {
  constructor(file) {
    super();
    this.size = file.size;
    this.readUint8Array = (offset, length) => file.read(offset, Math.min(length, file.size - offset));
  }
}

export async function open(file, { view, navigate, fail }) {
  const { signal } = file;
  const zip = new ZipReader(new ArchiveReader(file), { signal, checkCrc32: true });
  signal.addEventListener('abort', () => zip.close(), { once: true });
  const entries = new Map();
  const drm = () => { throw Object.assign(Error(), { code: ReaderError.DRM }); };
  for (const entry of await zip.getEntries()) {
    if (entry.encrypted) drm();
    if (!entry.directory) entries.set(entry.filename, entry);
  }
  if (entries.has('META-INF/rights.xml') || entries.has('META-INF/license.lcpl')) drm();

  async function bytes(path, frame = signal) {
    frame.throwIfAborted();
    const entry = entries.get(path);
    if (!entry) return null;
    return entry.getData(new Uint8ArrayWriter(), { signal: frame });
  }
  async function text(path, frame) {
    const data = await bytes(path, frame);
    if (!data) return null;
    const encoding = data[0] === 255 && data[1] === 254 ? 'utf-16le' :
      data[0] === 254 && data[1] === 255 ? 'utf-16be' : 'utf-8';
    return new TextDecoder(encoding).decode(data);
  }
  const encryption = await text('META-INF/encryption.xml');
  if (encryption) {
    const xml = new DOMParser().parseFromString(encryption, 'application/xml');
    const methods = Array.from(xml.getElementsByTagNameNS('*', 'EncryptionMethod'));
    if (!methods.length || methods.some(node => ![
      'http://www.idpf.org/2008/embedding', 'http://ns.adobe.com/pdf/enc#RC',
    ].includes(node.getAttribute('Algorithm')))) drm();
  }
  // Only use the package, spine and navigation parser. Never invoke the
  // library's HTML renderer, script loader or URL rewriting pipeline.
  const book = await new EPUB({
    loadText: path => path === 'META-INF/encryption.xml' ? null : text(path),
    getSize: path => entries.get(path)?.uncompressedSize,
  }).init();
  const sections = book.sections;
  if (!sections.length) throw Error();
  const indices = new Map(sections.map(({ id }, index) => [id, index]));
  function route(ref) {
    const index = indices.get(ref?.path);
    return index === undefined ? null : () => navigate(index, { anchor: ref.id });
  }
  function outline(items) {
    return items.map(({ label, href, subitems }) => ({
      title: label || 'Untitled', jump: route(resolve('', href)), address: href,
      children: outline(subitems || []),
    }));
  }
  async function content(index, frame, render) {
    const path = sections[index].id;
    const html = await text(path, frame);
    if (!html) throw Error();
    return chapter(html, path, route, render);
  }
  let map, currentRoot;
  function location() {
    const top = view.getBoundingClientRect().top;
    return { ...position(view), offset: view.scrollTop && map ? map.firstVisible(top) : 0 };
  }
  function restore(target, root) {
    reveal(view, map, target);
    if (target.match || target.bottom) return;
    const anchor = target.anchor && root.getElementById(target.anchor);
    let rect;
    if (anchor) rect = anchor.getBoundingClientRect();
    else if (target.offset > 0 && target.offset < map.text.length) {
      rect = map.range(target.offset, target.offset + 1).getBoundingClientRect();
    }
    if (rect?.height) view.scrollTop += rect.top - view.getBoundingClientRect().top - 3;
  }

  return {
    count: sections.length,
    outline: () => book.toc?.length ? outline(book.toc) : sections.map((section, i) => ({
      title: 'Chapter ' + (i + 1), jump: () => navigate(i), children: [],
    })),
    location,
    reflow: target => restore(target, currentRoot),
    async show(index, target, settings, frame) {
      const part = await content(index, frame, true);
      frame.throwIfAborted();
      const host = document.createElement('div');
      host.style.setProperty('--size', settings.size + 'px');
      host.style.setProperty('--leading', settings.leading);
      view.replaceChildren(host);
      const root = await part.display(host, path => bytes(path, frame), frame, fail);
      frame.throwIfAborted();
      currentRoot = root;
      frame.addEventListener('abort', () => { map = currentRoot = null; }, { once: true });
      map = textMap(part.article);
      restore(target, root);
    },
    async searchText(index, search) {
      const part = await content(index, search, false);
      return textMap(part.article).text;
    },
  };
}
