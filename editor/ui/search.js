import { ErrorCode } from '/sdk/nodi.js';
import { $, nodi, join, search, report } from './files.js';
import { openFile } from './tabs.js';

const form = $('#find');
const output = $('#results');
const status = $('#count');
const query = $('#query');
let running;

function cancel() {
  running?.abort();
  running = null;
  $('#stop').hidden = true;
  $('#find [type="submit"]').hidden = false;
}

export function reset() {
  cancel();
  status.textContent = '';
  output.replaceChildren();
}

export function sidebar(searching) {
  $('ui-split').classList.remove('collapsed');
  $('#explorer').hidden = searching;
  $('#finder').hidden = !searching;
  $('#search').setAttribute('aria-pressed', String(searching));
  if (searching) nodi.window.focus(query);
  else if (running) {
    cancel();
    status.textContent = 'Search canceled.';
  }
}

export function bindSearch(location) {
  async function start() {
    const folder = location();
    if (!query.value || !folder) return;
    reset();
    const controller = running = new AbortController();
    $('#stop').hidden = false;
    $('#find [type="submit"]').hidden = true;
    status.textContent = 'Searching…';
    let file, list, selected;
    let count = 0;
    let skipped = 0;
    let limited = false;
    const input = {
      ...folder, query: query.value, sensitive: $('#case').checked, regex: $('#regex').checked,
    };

    function receive(hit) {
      if (!hit.path) {
        limited = hit.limited;
        skipped = hit.skipped || 0;
        return;
      }
      if (file !== hit.path) {
        file = hit.path;
        const heading = document.createElement('h3');
        heading.title = file;
        heading.textContent = file.slice(join(folder.path, '').length);
        list = document.createElement('ui-list');
        list.setAttribute('compact', '');
        output.append(heading, list);
      }
      const item = document.createElement('ui-list-item');
      item.interactive = true;
      const preview = document.createElement('span');
      preview.textContent = hit.line + '  ' + hit.text.trim();
      item.title = preview.textContent;
      item.append(preview);
      item.addEventListener('click', () => {
        if (selected) selected.selected = false;
        selected = item;
        item.selected = true;
        openFile({ device: folder.device, path: hit.path }, hit);
      });
      list.append(item);
      status.textContent = 'Searching… ' + (++count).toLocaleString();
    }

    try {
      await search(input, controller.signal, receive);
      if (controller.signal.aborted) return;
      status.textContent = limited ? 'Stopped at 1,000 matching lines.' :
        (count ? count + (count === 1 ? ' matching line' : ' matching lines') : 'No matches') +
        (skipped ? ' · ' + skipped + ' unreadable' : '');
    } catch (error) {
      if (controller.signal.aborted) return;
      status.textContent = 'Search stopped.';
      if (input.regex && error.code === ErrorCode.INVALID_INPUT) {
        status.textContent = 'Invalid regular expression.';
      } else {
        report('Couldn’t search this folder.', error, start);
      }
    } finally {
      if (running === controller) cancel();
    }
  }

  form.addEventListener('submit', event => { event.preventDefault(); start(); });
  $('#stop').addEventListener('click', () => {
    cancel();
    status.textContent = 'Search canceled.';
  });
  $('#search').addEventListener('click', () =>
    sidebar($('#finder').hidden || $('ui-split').classList.contains('collapsed')));
  $('#back').addEventListener('click', () => sidebar(false));
  document.addEventListener('keydown', event => {
    if ((event.ctrlKey || event.metaKey) && event.shiftKey && event.key.toLowerCase() === 'f') {
      event.preventDefault();
      sidebar(true);
    }
  }, true);
}
