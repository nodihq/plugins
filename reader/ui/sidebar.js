import { element, empty, row } from './library.js';
import { message } from './files.js';

export function sidebar(nodi, jump) {
  const $ = id => document.getElementById(id);
  const panel = document.querySelector('aside');
  const results = $('results');
  const outline = $('outline');
  const term = $('term');
  let book, scan, current, timer;

  function stop() {
    clearTimeout(timer);
    scan?.abort();
    scan = null;
    $('cancel').hidden = true;
  }

  async function contents() {
    const owner = book;
    const list = element('ui-list');
    list.compact = true;
    outline.replaceChildren(empty('Loading…'));
    function append(items, depth) {
      for (const { title, jump, address, children } of items) {
        const item = row(title, jump);
        item.style.marginInlineStart = Math.min(5, depth) * 12 + 'px';
        if (!jump && address) item.title = address;
        list.append(item);
        append(children, depth + 1);
      }
    }
    try {
      append(await owner.outline(), 0);
      if (owner === book) outline.replaceChildren(list.childElementCount ? list : empty('No table of contents'));
    } catch (error) {
      if (owner === book) outline.replaceChildren(empty(message(error), contents));
    }
  }

  async function search() {
    stop();
    results.replaceChildren();
    $('status').textContent = '';
    const query = term.value.trim();
    if (!book || !query) return;
    const pattern = new RegExp(query.split(/\s+/).map(RegExp.escape).join('\\s+'), 'igu');
    scan = new AbortController();
    const { signal } = scan;
    const tree = element('ui-tree');
    tree.setAttribute('aria-label', 'Search results');
    const matches = [];
    const rows = [];
    results.append(tree);
    tree.addEventListener('open', ({ detail }) => {
      const match = matches[Number(detail.id)];
      jump(match.index, { match });
    });
    $('cancel').hidden = false;
    let displayed = 0;
    function progress(at) {
      if (rows.length !== displayed) {
        tree.setChildren(null, rows);
        displayed = rows.length;
      }
      const count = rows.length + (rows.length === 1 ? ' match' : ' matches');
      $('status').textContent = at < book.count ? count + ' · ' + at + '/' + book.count : count;
    }
    progress(0);
    const pause = () => new Promise(resolve => setTimeout(resolve, 0));
    try {
      let last = performance.now();
      for (let index = 0; index < book.count; index++) {
        const text = await book.searchText(index, signal);
        signal.throwIfAborted();
        for (const hit of text.matchAll(pattern)) {
          const start = hit.index, end = start + hit[0].length;
          const snippet = text.slice(Math.max(0, start - 16), end + 34).replace(/\s+/g, ' ');
          rows.push({ id: String(matches.length), text: snippet, detail: String(index + 1) });
          matches.push({ index, start, end });
        }
        if (performance.now() - last > 100 || index === 0 || index + 1 === book.count) {
          progress(index + 1);
          await pause();
          signal.throwIfAborted();
          last = performance.now();
        }
      }
      if (!rows.length) results.replaceChildren(empty('No matches'));
    } catch (error) {
      if (!signal.aborted) results.replaceChildren(empty(message(error), search));
    } finally {
      if (!signal.aborted) stop();
    }
  }

  function show(mode) {
    if (!book) mode = null;
    current = mode;
    panel.hidden = !mode;
    $('heading').textContent = mode === 'search' ? 'Find' : 'Contents';
    $('search').hidden = results.hidden = mode !== 'search';
    outline.hidden = mode !== 'outline';
    if (mode === 'search') {
      nodi.window.focus(term);
      if (nodi.window.selected) term.select();
    } else {
      stop();
      if (mode === 'outline' && !outline.childElementCount) contents();
    }
  }
  $('contents').onclick = () => show(current === 'outline' ? null : 'outline');
  $('find').onclick = () => show(current === 'search' ? null : 'search');
  $('hide').onclick = () => show(null);
  $('cancel').onclick = stop;
  $('query').onsubmit = event => { event.preventDefault(); search(); };
  term.addEventListener('input', () => {
    stop();
    timer = setTimeout(search, 300);
  });

  return {
    show,
    reset(next) {
      book = next;
      show(null);
      term.value = '';
      $('status').textContent = '';
      results.replaceChildren();
      outline.replaceChildren();
    },
  };
}
