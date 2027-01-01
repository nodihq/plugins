import { ErrorCode } from '/sdk/nodi.js';
import { folderPicker } from './folders.js';

function validSource(item, list) {
  if (typeof item?.path !== 'string' || typeof item.device !== 'string' ||
      !list.some(d => d.id === item.device)) return false;
  const path = item.path;
  return /^(?:\/(?![\\/]|\?\?[\\/])|[a-z]:[\\/](?![\\/]))/i.test(path) &&
    !path.includes('\0') && /\.torrent$/i.test(path) &&
    !path.split(/[\\/]/).some(part => part === '.' || part === '..');
}

export function createDownloads(env) {
  const { $, nodi, devices, call, open, bytes, message, options, banner, watch } = env;
  folderPicker(env);
  const dialog = $('create');
  const target = $('target');
  const submit = $('download');
  let sources = [];
  let reviews = [];
  let pending;
  let sending = false;
  let remembered;
  const lines = () => $('links').value.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
  const magnets = () => lines().filter(s => /^magnet:/i.test(s));
  const needsReview = () => (magnets().length || sources.length) && !reviews.length;

  function refresh() {
    $('sources').textContent = sources.map(s => s.name || s.path).join('\n');
    $('clear').hidden = !sources.length;
    $('reading').hidden = !pending;
    submit.textContent = needsReview() ? 'Review files' : 'Download';
    submit.disabled = Boolean(pending) || sending || !target.value;
    target.disabled = $('links').disabled = $('choose').disabled = $('clear').disabled = sending;
  }

  function clearReview() {
    pending?.abort();
    pending = null;
    reviews = [];
    $('choices').replaceChildren();
    banner(dialog);
    refresh();
  }

  function showFiles(review) {
    const section = document.createElement('section');
    const all = document.createElement('ui-checkbox');
    all.textContent = review.name;
    all.checked = true;
    section.append(all);
    const boxes = review.files.map(file => {
      const row = document.createElement('div');
      row.className = 'choice';
      const box = document.createElement('ui-checkbox');
      box.textContent = box.title = file.path;
      box.checked = true;
      box.onchange = () => { all.checked = boxes.every(item => item.checked); };
      const size = document.createElement('span');
      size.textContent = bytes(file.size);
      row.append(box, size);
      section.append(row);
      return box;
    });
    all.onchange = () => boxes.forEach(box => { box.checked = all.checked; });
    $('choices').append(section);
    return { ticket: review.ticket, boxes };
  }

  async function inspect(device, source, signal) {
    const local = source instanceof File;
    const magnet = typeof source === 'string';
    const input = magnet ? { link: source } : local ? {} : { device: source.device, path: source.path };
    const stream = await open(device, magnet ? 'resolve' : 'inspect', input, signal);
    const close = () => stream.close();
    if (signal.aborted) { close(); return; }
    signal.addEventListener('abort', close);
    try {
      if (local) {
        for await (const chunk of source.stream()) await stream.write(chunk);
        await stream.end();
      }
      let text = '';
      const decoder = new TextDecoder();
      for (;;) {
        const chunk = await stream.read();
        if (!chunk) break;
        text += decoder.decode(chunk, { stream: true });
      }
      const result = JSON.parse(text + decoder.decode());
      if (result.error) throw { code: result.error, source: true };
      return result;
    } finally {
      signal.removeEventListener('abort', close);
      close();
    }
  }

  async function review() {
    clearReview();
    const controller = new AbortController();
    pending = controller;
    refresh();
    try {
      // Open every magnet in the same user action. Files can only trigger inspect.
      const items = [...magnets(), ...sources];
      let failure;
      const data = (await Promise.all(items.map(async item => {
        try { return await inspect(target.value, item, controller.signal); }
        catch (error) {
          if (!(item instanceof File)) throw error;
          failure = error;
        }
      }))).filter(Boolean);
      if (controller.signal.aborted) return;
      if (failure && !data.length) throw failure;
      if (failure) banner(dialog, 'Couldn’t read some torrents.');
      reviews = data.map(showFiles);
    } catch (error) {
      if (controller.signal.aborted) return;
      controller.abort();
      const text = error.code === ErrorCode.INVALID_INPUT ? 'Invalid magnet link or unsafe torrent file.' :
        error.code === ErrorCode.TIMEOUT ? 'No peers sent the file list.' : message(error);
      banner(dialog, text, review);
    } finally {
      if (pending === controller) { pending = null; refresh(); }
    }
  }

  function setTarget() {
    clearReview();
    const d = devices.get(target.value);
    $('folder').value = d?.data?.folder || '';
    if (d?.error) banner(dialog, message(d.error), () => watch(d));
    if (sources.length && !magnets().length && d?.data) review();
  }
  function start(files = []) {
    sources = files;
    $('links').value = '';
    $('picker').value = '';
    options(target, $('filter').value || remembered);
    setTarget();
    const d = devices.get(target.value);
    if (!files.length && d?.error && d.online) watch(d);
    if (!dialog.open) dialog.showModal();
  }

  function rememberDrop(dropped) {
    nodi.window.setSession({ dropped }).catch(() => {});
    $('redrop').hidden = true;
  }

  async function openDrop(id) {
    const files = [];
    let skipped = false;
    try {
      for await (const { file } of nodi.files.dropped(id)) {
        if (file && /\.torrent$/i.test(file.name)) files.push(file);
        else skipped = true;
      }
    } catch (error) {
      if (error.code === ErrorCode.NOT_FOUND) {
        $('redrop').hidden = false;
        return;
      }
      skipped = true;
    }
    if (files.length) {
      rememberDrop(files.map(file => file.name));
      if (dialog.open) {
        sources = files;
        if (!magnets().length) review();
        else clearReview();
      } else start(files);
    }
    if (skipped || !files.length) nodi.notices.show({ kind: 'error', text: 'Couldn’t read some torrents.' });
  }

  nodi.drag.target(document.body, {
    accepts: ['browser-files'],
    onOver: () => sending ? null : { copy: 'Add torrents' },
    onDrop: ({ value }) => openDrop(value.files),
  });

  $('new').onclick = () => start();
  target.onchange = () => {
    setTarget();
    const d = devices.get(target.value);
    if (d?.error && d.online) watch(d);
  };
  dialog.addEventListener('close', () => {
    sources = [];
    rememberDrop(null);
    clearReview();
  });
  $('links').oninput = clearReview;
  $('choose').onclick = () => { $('picker').value = ''; $('picker').click(); };
  $('picker').onchange = () => {
    rememberDrop(null);
    sources = [...$('picker').files];
    if (sources.length && !magnets().length) review();
    else clearReview();
  };
  $('clear').onclick = () => { sources = []; rememberDrop(null); clearReview(); };

  submit.onclick = async () => {
    const links = lines().filter(s => !/^magnet:/i.test(s));
    if (links.some(s => !/^https?:\/\//i.test(s) || !URL.canParse(s))) {
      banner(dialog, 'Enter HTTP, HTTPS or magnet links, one per line.');
      return;
    }
    if (needsReview()) { review(); return; }
    if (!links.length && !reviews.length) { banner(dialog, 'Add a link or choose a torrent file.'); return; }
    const folder = $('folder').value;
    if (!folder) { banner(dialog, 'Choose a download folder.'); return; }
    const torrents = reviews.map(({ ticket, boxes }) => ({
      ticket, files: boxes.flatMap((box, i) => box.checked ? [i] : []),
    }));
    if (torrents.some(t => !t.files.length)) { banner(dialog, 'Choose at least one file in each torrent.'); return; }
    const device = target.value;
    sending = true;
    refresh();
    try {
      await call(device, 'add', { folder, links, torrents });
      remembered = device;
      if ($('filter').value) $('filter').value = device;
      $('tabs').value = 'all';
      $('tabs').dispatchEvent(new Event('change'));
      dialog.close();
    } catch (error) {
      if (error.code === ErrorCode.NOT_FOUND && reviews.length) {
        banner(dialog, 'Check the folder and refresh the file list.', review);
      } else banner(dialog, message(error));
    } finally { sending = false; refresh(); }
  };

  return {
    failed(d) {
      if (dialog.open && d.id === target.value) banner(dialog, message(d.error), () => watch(d));
    },
    connected(d) {
      if (dialog.open && d.id === target.value) {
        banner(dialog);
        if (!$('folder').value) $('folder').value = d.data.folder;
        if (!pending && needsReview() && !magnets().length) review();
      }
    },
    async fromFiles(list) {
      const files = nodi.window.params?.open;
      const saved = await nodi.window.getSession().catch(() => null);
      if (saved?.dropped) {
        $('redrop').hidden = false;
        $('redrop').title = saved.dropped.join(', ');
        return;
      }
      if (files?.[0]?.dropped) {
        if (!saved) await openDrop(files[0].dropped);
        return;
      }
      if (!Array.isArray(files) || !files.length || !files.every(item => validSource(item, list))) return;
      // A restored, covered window must never move keyboard focus.
      const show = () => {
        if (nodi.window.selected) start(files);
        else setTimeout(show, 250);
      };
      show();
    },
  };
}
