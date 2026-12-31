import {el, box, button, icon, input, copy, nodi, ErrorCode, target, describe, notice} from './controls.js';

const limit = 5 * 1024 * 1024;
export function bytes(n) {
  if (n < 1024) return n + ' B';
  if (n < 1024 ** 2) return (n / 1024).toFixed(1) + ' KB';
  return (n / 1024 ** 2).toFixed(2) + ' MB';
}

export function dispose(job) {
  if (!job) return;
  job.ready = null;
  job.abort.abort();
  job.stream?.close();
  if (job.image) URL.revokeObjectURL(job.image);
}

export function cancel(job) {
  job.pending = false;
  job.error = 'Request canceled.';
  dispose(job);
}

// Events are newline-delimited JSON, independent of transport chunk boundaries.
// Keep reading after completion to notice a lost response file on disconnect.
export async function run(job, request, file, update, history) {
  const decoder = new TextDecoder();
  let partial = '';
  const chunks = [];
  let length = 0;
  try {
    job.stream = await nodi.devices.open(target(job.device, 'send', request, {signal: job.abort.signal}));
    if (job.abort.signal.aborted) return;
    if (file) {
      // The opening message carries the size. Keep the write side open
      // after the bytes so the backend retains the response.
      for await (const chunk of file.stream()) {
        for (let offset = 0; offset < chunk.length; offset += 32768) {
          await job.stream.write(chunk.subarray(offset, offset + 32768));
        }
      }
      file = null;
    }
    for (;;) {
      const bytes = await job.stream.read();
      if (bytes === null) break;
      partial += decoder.decode(bytes, {stream: true});
      const lines = partial.split('\n');
      partial = lines.pop();
      for (const line of lines) {
        const event = JSON.parse(line);
        if (event.chunk) {
          const chunk = Uint8Array.from(atob(event.chunk), c => c.charCodeAt(0));
          if (length + chunk.length > limit) throw Error('Preview is too large.');
          chunks.push(chunk);
          length += chunk.length;
          continue;
        }
        if (event.error) {
          job.error = event.error;
          job.pending = false;
          history();
        } else if (event.status) {
          const {status, protocol, headers, redirects, contentType, gzip} = event;
          Object.assign(job, {status, protocol, headers, redirects, contentType, gzip, transferred: 0});
        } else if (event.id) {
          const body = new Uint8Array(length);
          let pos = 0;
          for (const chunk of chunks) { body.set(chunk, pos); pos += chunk.length; }
          chunks.length = 0;
          Object.assign(job, {id: event.id, pending: false, size: event.size, transferred: event.transferred,
            ms: event.ms, historyError: event.historyError});
          preview(job, body);
          history();
        } else {
          job.size = event.size;
          job.transferred = event.transferred;
        }
        update();
      }
    }
    if (job.pending) job.error = 'The response stream ended unexpectedly.';
  } catch (e) {
    if (!job.abort.signal.aborted) job.error = file && !e.code ? 'Could not read the dropped file.' : describe(e);
  } finally {
    job.stream?.close();
    if (!job.abort.signal.aborted) {
      job.pending = false;
      if (job.id) { job.id = ''; job.expired = true; }
      update();
    }
  }
}

function preview(job, data) {
  const type = job.contentType.split(';')[0].trim().toLowerCase();
  job.truncated = job.size > data.length;
  if (type.startsWith('image/') && data.length && !job.truncated) {
    job.image = URL.createObjectURL(new Blob([data], {type}));
  }
  const charset = job.contentType.match(/charset\s*=\s*["']?([^;"'\s]+)/i)?.[1];
  if (type.startsWith('text/') || /json|xml|javascript|yaml|urlencoded/.test(type) || charset ||
      (!type && !data.subarray(0, 512).includes(0))) {
    let decoder;
    try { decoder = new TextDecoder(charset || 'utf-8'); }
    catch { decoder = new TextDecoder(); job.encodingWarning = true; }
    job.text = decoder.decode(data, {stream: job.truncated});
    if (!job.truncated && (/json/.test(type) || /^\s*[[{]/.test(job.text))) {
      try {
        JSON.parse(job.text);
        job.pretty = formatJSON(job.text);
        job.view = 'json';
      } catch { /* A mislabeled response remains readable as text. */ }
    }
  } else {
    const lines = [];
    for (let i = 0; i < Math.min(data.length, 1024); i += 16) {
      lines.push(i.toString(16).padStart(6, '0') + '  ' +
        [...data.subarray(i, i + 16)].map(b => b.toString(16).padStart(2, '0')).join(' '));
    }
    job.text = lines.join('\n');
    job.binary = true;
  }
}

// Preserve duplicate keys and exact number spelling. Positions in the
// formatted text allow folding without constructing a DOM node per scalar.
export function formatJSON(source) {
  JSON.parse(source);
  const tokens = source.matchAll(/"(?:\\.|[^"\\])*"|[{}[\],:]|[^\s{}[\],:"]+/g);
  let depth = 0, result = '', last = '';
  for (const [token] of tokens) {
    if (token === '}' || token === ']') depth--;
    const empty = (last === '{' && token === '}') || (last === '[' && token === ']');
    if (!empty && (last === '{' || last === '[' || last === ',' || token === ']' || token === '}')) {
      result += '\n' + '  '.repeat(Math.min(80, depth));
    }
    if (token === '[' || token === '{') depth++;
    result += token === ':' ? ': ' : token;
    last = token;
    if (result.length > limit) throw Error('Formatted JSON exceeds 5 MB.');
  }
  return result;
}

function folded(text) {
  const root = box('json');
  let parent = root, buffer = '', count = 0;
  const flush = () => { if (buffer) parent.append(buffer.slice(0, -1)); buffer = ''; };
  for (const line of text.split('\n')) {
    const code = line.trimStart();
    if (/[{[]$/.test(code)) {
      if (++count > 3000) return el('pre', {}, text);
      flush();
      const details = el('details', {open: count < 30}, el('summary', {}, code));
      parent.append(details);
      parent = details;
    } else if (/^[}\]]/.test(code)) {
      flush();
      parent.append(box('end', code));
      parent = parent.parentElement;
    } else buffer += code + '\n';
  }
  flush();
  return root;
}

function findBar(job, view, show) {
  let index = -1;
  const label = el('small');
  const query = input('Find in body', job.query || '', value => {
    job.query = value;
    index = -1;
    find(1);
  }, 'search');
  function find(step) {
    if (!query.value) { label.textContent = ''; show(); return; }
    const text = job.view === 'json' ? job.pretty : job.text;
    const q = query.value.toLowerCase();
    const haystack = text.toLowerCase();
    const pos = step > 0 ? haystack.indexOf(q, index + 1) : index <= 0 ? -1 : haystack.lastIndexOf(q, index - 1);
    index = pos >= 0 ? pos : step > 0 ? haystack.indexOf(q) : haystack.lastIndexOf(q);
    label.textContent = index < 0 ? 'No match' : '';
    if (index < 0) { show(); return; }
    const mark = el('mark', {}, text.slice(index, index + q.length));
    view.replaceChildren(el('pre', {}, text.slice(0, index), mark, text.slice(index + q.length)));
    mark.scrollIntoView({block: 'center'});
  }
  query.addEventListener('keydown', e => { if (e.key === 'Enter') find(e.shiftKey ? -1 : 1); });
  const bar = box('find', query, label, icon('chevron-up', 'Previous', () => find(-1)),
    icon('chevron-down', 'Next', () => find(1)),
    icon('copy', 'Copy body', () => copy(job.view === 'json' ? job.pretty : job.text)));
  if (job.query) find(1);
  return bar;
}

async function download(job, refresh) {
  const {signal} = job.abort;
  let stream;
  const close = () => stream?.close();
  let content = job.ready;
  job.ready = null;
  job.downloading = true;
  try {
    if (!content) {
      refresh();
      stream = await nodi.devices.open(target(job.device, 'download', {id: job.id}, {signal}));
      signal.throwIfAborted();
      signal.addEventListener('abort', close, {once: true});
      const chunks = [];
      for (let chunk; (chunk = await stream.read()) !== null;) chunks.push(chunk);
      content = new Blob(chunks);
      if (content.size !== job.size) throw Error('The response stream ended unexpectedly.');
    }
    signal.throwIfAborted();
    try {
      await nodi.files.download({name: 'response', content});
    } catch (error) {
      if (error.code === ErrorCode.DENIED && !signal.aborted) job.ready = content;
      else if (error.code !== ErrorCode.CANCELED) notice('Cannot download.', 'error');
    }
  } catch (error) {
    if (!signal.aborted && error.code !== ErrorCode.CANCELED) notice(describe(error), 'error');
  } finally {
    signal.removeEventListener('abort', close);
    close();
    job.downloading = false;
    if (!signal.aborted) refresh();
  }
}

export function response(panel, job, save) {
  panel.job = job;
  const refresh = () => { if (panel.job === job) response(panel, job, save); };
  panel.replaceChildren();
  if (!job) {
    panel.append(el('ui-empty', {}, 'Send a request to see the response.'));
    return;
  }
  const top = box('summary');
  panel.append(top);
  if (job.status) {
    const variant = job.status >= 400 ? 'danger' : job.status >= 300 ? 'caution' : 'positive';
    top.append(el('ui-badge', {variant}, String(job.status)), el('span', {}, job.protocol));
  }
  if (job.pending) top.append(el('span', {}, 'Receiving…'));
  if (job.ms != null) top.append(el('span', {}, job.ms + ' ms'));
  if (job.gzip) {
    top.append(el('span', {title: job.transferred + ' bytes'}, bytes(job.transferred) + ' transferred'),
      el('span', {title: job.size + ' bytes'}, bytes(job.size) + ' decompressed'));
  } else {
    top.append(el('span', {title: job.size + ' bytes'}, bytes(job.size)));
  }
  if (job.id) top.append(button('Save as file', () => save(job), {class: 'push', size: 'small'}));
  if (job.id || job.ready) {
    const get = button('Download', () => download(job, refresh), {size: 'small', disabled: job.downloading});
    get.prepend(el('ui-icon', {name: 'download'}));
    if (job.ready) {
      const close = button('Close', () => { job.ready = null; refresh(); }, {size: 'small'});
      get.slot = close.slot = 'actions';
      panel.append(el('ui-banner', {}, 'The file is ready.', get, close));
    } else top.append(get);
  }
  if (job.error) panel.append(el('ui-banner', {variant: 'danger'}, job.error));
  if (job.pending || job.text == null) return;
  if (job.expired) panel.append(el('small', {}, 'Disconnected. Only the preview is available.'));
  if (job.encodingWarning) panel.append(el('small', {}, 'Unknown charset. Showing UTF-8.'));
  if (job.truncated) panel.append(el('small', {}, 'Preview limited to the first 5 MB.'));
  if (job.historyError) panel.append(el('small', {}, 'Could not save history.'));
  const tabs = el('ui-tabs', {'aria-label': 'Response'});
  const view = box('view');
  const choices = [];
  if (job.image) choices.push(['image', 'Image']);
  if (job.pretty) choices.push(['json', 'JSON']);
  choices.push(['raw', job.binary ? 'Hex' : 'Text'], ['headers', 'Headers'], ['redirects', 'Redirects']);
  for (const [value, name] of choices) tabs.append(el('ui-tab', {value}, name));
  job.view ||= choices[0][0];
  tabs.value = job.view;
  tabs.addEventListener('change', () => { job.view = tabs.value; response(panel, job, save); });
  panel.append(tabs, view);
  function show() {
    view.replaceChildren();
    if (job.view === 'image') {
      const image = el('img', {alt: 'Response image', src: job.image});
      image.onerror = () => view.replaceChildren('Cannot preview this image. See Hex or save the file.');
      view.append(image);
    } else if (job.view === 'headers') {
      const list = el('dl');
      for (const [name, values] of Object.entries(job.headers)) list.append(el('dt', {}, name), el('dd', {}, values.join('\n')));
      view.append(list);
    } else if (job.view === 'redirects') {
      if (!job.redirects.length) view.append('No redirects');
      else view.append(el('ol', {}, ...[job.address, ...job.redirects].map(url => el('li', {}, url))));
    } else if (job.view === 'json') view.append(folded(job.pretty));
    else view.append(el('pre', {}, job.text || 'Empty body'));
  }
  show();
  if (['json', 'raw'].includes(job.view)) view.before(findBar(job, view, show));
}
