import { AnnotationMode, AnnotationType, getDocument, PDFDataRangeTransport, PDFWorker,
  PasswordResponses, TextLayer } from './vendor/pdf.js';
import workerSource from './vendor/worker.js';
import resources from './vendor/resources.js';
import { ReaderError } from './files.js';
import { link, position, reveal, textMap } from './reading.js';

class BinaryDataFactory {
  async fetch({ filename }) {
    const load = resources.get(filename);
    if (!load) throw Error('Unknown PDF resource');
    const module = await load();
    return Uint8Array.fromBase64(module.default);
  }
}

export async function open(file, { view, navigate, unlock, fail }) {
  const { signal } = file;
  const chunkSize = 128 * 1024;
  const initial = await file.read(0, Math.min(file.size, chunkSize));
  signal.throwIfAborted();

  class Transport extends PDFDataRangeTransport {
    requestDataRange(begin, end) {
      file.read(begin, end - begin).then(bytes => {
        if (!signal.aborted) this.onDataRange(begin, bytes);
      }).catch(fail);
    }
  }
  const url = URL.createObjectURL(new Blob([workerSource], { type: 'text/javascript' }));
  // Browsers refuse module workers from a blob in a sandboxed page.
  const port = new Worker(url);
  URL.revokeObjectURL(url);
  port.onerror = () => fail(Error());
  const worker = new PDFWorker({ port });
  const task = getDocument({
    worker, range: new Transport(file.size, initial, initial.length === file.size), rangeChunkSize: chunkSize,
    disableStream: true, disableAutoFetch: true, disableWorkerRendering: true,
    isEvalSupported: false, useWasm: false, useWorkerFetch: false, enableXfa: false,
    useSystemFonts: false, cMapPacked: true, BinaryDataFactory,
  });
  signal.addEventListener('abort', () => {
    port.onerror = null;
    const stop = () => {
      worker.destroy();
      port.terminate();
    };
    // Let PDF.js remove fonts from document.fonts before stopping the port.
    const timeout = setTimeout(stop, 1500);
    task.destroy().catch(() => {}).finally(() => { clearTimeout(timeout); stop(); });
  }, { once: true });
  task.onPassword = async (submit, reason) => {
    const value = await unlock(reason === PasswordResponses.INCORRECT_PASSWORD);
    if (signal.aborted) return;
    if (value === null) return fail(Object.assign(Error(), { code: ReaderError.LOCKED }));
    submit(value);
  };
  const doc = await task.promise;
  let active = 0;
  let idleTimer, cleaning;
  signal.addEventListener('abort', () => clearTimeout(idleTimer), { once: true });

  function cleanup() {
    if (active || signal.aborted) return;
    cleaning = doc.cleanup().catch(error => {
      if (!signal.aborted) console.warn('PDF cleanup failed', error);
    }).finally(() => { cleaning = null; });
  }

  async function run(fn) {
    clearTimeout(idleTimer);
    // PDF.js must finish clearing shared resources before rendering resumes.
    if (cleaning) await cleaning;
    signal.throwIfAborted();
    active++;
    try {
      return await fn();
    } finally {
      if (--active === 0 && !signal.aborted) {
        port.postMessage('reader:trim');
        // Reuse document caches across rapid page turns and search batches.
        idleTimer = setTimeout(cleanup, 2000);
      }
    }
  }

  async function destination(dest) {
    if (typeof dest === 'string') dest = await doc.getDestination(dest);
    if (!Array.isArray(dest)) return;
    const [ref, mode, left, top] = dest;
    const index = Number.isInteger(ref) ? ref : await doc.getPageIndex(ref);
    const y = mode?.name === 'XYZ' ? top : ['FitH', 'FitBH'].includes(mode?.name) ? left : null;
    if (index >= 0 && index < doc.numPages) navigate(index, { pdfY: y });
  }

  function action(item) {
    if (item.dest) return () => run(() => destination(item.dest)).catch(fail);
    return null;
  }
  function outline(items) {
    return items.flatMap(item => {
      const children = outline(item.items || []);
      return item.dest || item.url || children.length
        ? [{ title: item.title, jump: action(item), address: item.url, children }]
        : [];
    });
  }

  function links(sheet, annotations, viewport) {
    for (const item of annotations) {
      if (item.annotationType !== AnnotationType.LINK || !item.rect) continue;
      const jump = action(item);
      const address = item.url || item.unsafeUrl;
      if (!jump && !address) continue;
      const [x1, y1, x2, y2] = viewport.convertToViewportRectangle(item.rect);
      const area = document.createElement('span');
      area.className = 'pdf-link';
      area.setAttribute('aria-label', jump ? 'Go to destination' : address);
      Object.assign(area.style, {
        left: Math.min(x1, x2) + 'px', top: Math.min(y1, y2) + 'px',
        width: Math.abs(x2 - x1) + 'px', height: Math.abs(y2 - y1) + 'px',
      });
      link(area, address, jump);
      sheet.append(area);
    }
  }

  async function draw(index, target, settings, frame) {
    const page = await doc.getPage(index + 1);
    frame.throwIfAborted();
    const rotation = (page.rotate + settings.rotation) % 360;
    const unit = page.getViewport({ scale: 1, rotation });
    const width = (view.clientWidth - 32) / unit.width;
    const height = (view.clientHeight - 32) / unit.height;
    const scale = settings.zoom === 'width' ? width :
      settings.zoom === 'page' ? Math.min(width, height) : Number(settings.zoom) / 100;
    const viewport = page.getViewport({ scale, rotation });
    const sheet = document.createElement('div');
    sheet.className = 'sheet';
    sheet.style.width = viewport.width + 'px';
    sheet.style.height = viewport.height + 'px';
    sheet.style.setProperty('--total-scale-factor', scale * page.userUnit);
    const canvas = document.createElement('canvas');
    const ratio = Math.min(devicePixelRatio, 8192 / Math.max(viewport.width, viewport.height),
      Math.sqrt(16_777_216 / (viewport.width * viewport.height)));
    canvas.width = Math.ceil(viewport.width * ratio);
    canvas.height = Math.ceil(viewport.height * ratio);
    const layer = document.createElement('div');
    layer.className = 'textLayer';
    sheet.append(canvas, layer);
    view.replaceChildren(sheet);
    const drawing = page.render({
      canvas, viewport, transform: [ratio, 0, 0, ratio, 0, 0],
      annotationMode: AnnotationMode.ENABLE,
    });
    let text;
    frame.addEventListener('abort', () => {
      drawing.cancel();
      text?.cancel();
      canvas.width = canvas.height = 0;
      sheet.remove();
      page.cleanup();
    }, { once: true });
    const [, content, annotations] = await Promise.all([
      drawing.promise, page.getTextContent(), page.getAnnotations({ intent: 'display' }),
    ]);
    frame.throwIfAborted();
    text = new TextLayer({ viewport, container: layer, textContentSource: content });
    await text.render();
    frame.throwIfAborted();
    links(sheet, annotations, viewport);
    reveal(view, textMap(layer), target);
    if (Number.isFinite(target.pdfY)) {
      view.scrollTop = viewport.convertToViewportPoint(0, target.pdfY)[1];
    }
    return Math.round(scale * 100);
  }

  return {
    count: doc.numPages,
    outline: () => run(async () => outline(await doc.getOutline() || [])),
    location: () => position(view),
    show: (...args) => run(() => draw(...args)),
    searchText: (index, search) => run(async () => {
      const page = await doc.getPage(index + 1);
      search.throwIfAborted();
      const reader = page.streamTextContent().getReader();
      const cancel = () => reader.cancel().catch(() => {});
      search.addEventListener('abort', cancel, { once: true });
      try {
        let text = '';
        for (;;) {
          const { value, done } = await reader.read();
          if (done) return text;
          for (const item of value.items) text += item.str + (item.hasEOL ? ' ' : '');
        }
      } finally {
        search.removeEventListener('abort', cancel);
        reader.releaseLock();
      }
    }),
  };
}
