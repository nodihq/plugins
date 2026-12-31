import { $, call, icon, nodi, pages, thumbnails, timestamp } from './api.js';

const header = 44;
const gap = 4;
const name = (month, style) => new Date(month + '-01T12:00:00Z')
  .toLocaleString('en', { month: style, year: 'numeric', timeZone: 'UTC' });

export function gallery(open, report) {
  const scroll = $('#scroll');
  const grid = $('#grid');
  const timeline = $('#timeline');
  const tiles = new Map();
  const headings = new Map();
  const batches = new Set();
  let months = [];
  let columns, pitch, frame, paused = false;

  // Each month owns a fixed span before any item or thumbnail arrives.
  function layout() {
    if (!grid.clientWidth) return;
    const old = months.find(m => m.end > scroll.scrollTop);
    const offset = old ? Math.max(0, Math.floor((scroll.scrollTop - old.top - header) / pitch)) * columns : 0;
    columns = Math.max(2, Math.round((grid.clientWidth + gap) / 146));
    pitch = (grid.clientWidth + gap) / columns;
    let y = 0;
    for (const m of months) {
      m.top = y;
      y += header + Math.ceil(m.count / columns) * pitch + 6;
      m.end = y;
    }
    grid.style.height = y + 'px';
    if (old && offset) scroll.scrollTop = old.top + header + Math.floor(offset / columns) * pitch;
    schedule();
  }

  function set(sources, reset) {
    const anchor = months.find(m => m.end > scroll.scrollTop);
    const shift = anchor && scroll.scrollTop - anchor.top;
    clear();
    const grouped = new Map();
    for (const source of sources) {
      for (const { month, count } of source.months) {
        if (!grouped.has(month)) grouped.set(month, { month, count: 0, sources: [] });
        const group = grouped.get(month);
        group.count += count;
        group.sources.push(source);
      }
    }
    months = [...grouped.values()].sort((a, b) => b.month.localeCompare(a.month));
    timeline.hidden = !months.length;
    timeline.replaceChildren(...months.map(m => {
      const node = document.createElement('ui-nav-item');
      node.value = m.month;
      node.textContent = name(m.month, 'short');
      // Selecting the current month again does not emit a change event.
      node.onclick = () => { scroll.scrollTop = m.top; };
      m.link = node;
      return node;
    }));
    layout();
    const match = months.find(m => m.month === anchor?.month);
    scroll.scrollTop = !reset && match ? match.top + shift : 0;
    return months.reduce((sum, m) => sum + m.count, 0);
  }

  // Load compact ID and date pages only for visible months. Paths and EXIF
  // stay on the device until the viewer requests an individual item.
  async function load(m, signal, index, prompt = false) {
    if (m.items?.[index]) return m.items;
    // A single sorted source permits direct seeks, even into a large import
    // with the same modification date on every file.
    if (m.sources.length === 1) {
      const { device, folder } = m.sources[0];
      const offset = Math.floor(index / 1024) * 1024;
      const page = await call(device.id, 'page', { folder, month: m.month, offset }, signal, prompt);
      signal.throwIfAborted();
      m.items ??= [];
      page.items.forEach((row, i) => { m.items[offset + i] = { ...row, device }; });
      return m.items;
    }
    const groups = await Promise.all(m.sources.map(async ({ device, folder }) => {
      try {
        const rows = await pages(device.id, 'page', { folder, month: m.month }, 'items', signal, prompt);
        return rows.map(row => ({ ...row, device }));
      } catch (error) {
        if (!signal.aborted) report(device, error);
        return [];
      }
    }));
    signal.throwIfAborted();
    m.items = groups.flat().sort((a, b) => {
      const x = a.taken.slice(0, 19), y = b.taken.slice(0, 19);
      return x === y ? 0 : x > y ? -1 : 1;
    });
    return m.items;
  }

  function drop(tile) {
    tile.node.remove();
    if (tile.url) URL.revokeObjectURL(tile.url);
  }

  function clear() {
    for (const m of months) {
      m.pending?.abort();
      m.pending = null;
      m.failed = false;
    }
    for (const batch of batches) batch.controller.abort();
    for (const tile of tiles.values()) drop(tile);
    tiles.clear();
    headings.clear();
    grid.replaceChildren();
  }

  function schedule() {
    if (!frame && !paused) frame = requestAnimationFrame(draw);
  }

  function draw() {
    frame = null;
    if (paused || !nodi.window.visible || !grid.clientWidth) return;
    const top = scroll.scrollTop, bottom = top + scroll.clientHeight;
    const visible = new Set();
    const active = months.find(m => m.end > top);
    if (active && active.month !== timeline.value) {
      timeline.value = active.month;
      const link = active.link;
      const y = link.getBoundingClientRect().top - timeline.getBoundingClientRect().top;
      if (y < 0 || y + link.offsetHeight > timeline.clientHeight) {
        timeline.scrollTop += y - timeline.clientHeight / 2;
      }
    }
    for (const m of months) {
      if (m.end <= top || m.top >= bottom) {
        m.pending?.abort();
        m.pending = null;
        if (headings.has(m)) {
          headings.get(m).remove();
          headings.delete(m);
        }
        if (m.end < top - 2000 || m.top > bottom + 2000) m.items = null;
        continue;
      }
      if (!headings.has(m)) {
        const label = document.createElement('h2');
        const total = document.createElement('span');
        total.textContent = m.count.toLocaleString();
        label.append(name(m.month, 'long'), total);
        grid.append(label);
        headings.set(m, label);
      }
      headings.get(m).style.top = m.top + 'px';
      const y = m.top + header;
      const start = Math.max(0, Math.floor((top - y) / pitch) * columns);
      const end = Math.min(m.count, Math.ceil((bottom - y) / pitch) * columns);
      const missing = !m.items?.[start] ? start : end - 1;
      if (end > start && !m.items?.[missing] && !m.failed && !m.pending) {
        const controller = m.pending = new AbortController();
        load(m, controller.signal, missing).then(items => {
          if (!items[missing]) m.failed = true;
          schedule();
        }).catch(error => {
          if (controller.signal.aborted) return;
          m.failed = true;
          report(m.sources[0].device, error);
        }).finally(() => {
          if (m.pending === controller) m.pending = null;
        });
      }
      for (let i = start; i < end; i++) {
        const key = m.month + '/' + i;
        visible.add(key);
        if (!tiles.has(key)) {
          const node = document.createElement('ui-button');
          node.className = 'tile';
          node.disabled = true;
          node.setAttribute('aria-label', 'Loading photo');
          node.onclick = () => open(months, months.indexOf(m), i, load);
          tiles.set(key, { node });
          grid.append(node);
        }
        const tile = tiles.get(key);
        const { node } = tile;
        Object.assign(node.style, {
          top: y + Math.floor(i / columns) * pitch + 'px',
          left: i % columns * pitch + 'px',
          width: pitch - gap + 'px', height: pitch - gap + 'px',
        });
        const item = m.items?.[i];
        if (item && !tile.item) {
          tile.item = item;
          node.disabled = false;
          node.title = item.device.name + ' · ' + timestamp(item.taken);
          node.setAttribute('aria-label', item.ext.toUpperCase() + ' · ' + node.title);
          if (item.kind !== 'image') placeholder(tile);
        }
      }
    }
    for (const [key, tile] of tiles) {
      if (visible.has(key)) continue;
      drop(tile);
      tiles.delete(key);
    }
    for (const batch of batches) {
      if (batch.tiles.every(t => !t.node.isConnected || t.complete)) batch.controller.abort();
    }
    pump();
  }

  function placeholder(tile) {
    tile.complete = true;
    const { kind, ext } = tile.item;
    tile.node.replaceChildren(icon(kind === 'video' ? 'play' : 'image', 26), ext.toUpperCase());
  }

  function pump() {
    if (paused || !nodi.window.visible) return;
    const waiting = [...tiles.values()].filter(t => t.item?.kind === 'image' && !t.complete && !t.batch);
    while (waiting.length && batches.size < 4) {
      const device = waiting[0].item.device;
      const batch = { tiles: [], controller: new AbortController() };
      for (let i = 0; i < waiting.length && batch.tiles.length < 16;) {
        if (waiting[i].item.device.id !== device.id) { i++; continue; }
        const [tile] = waiting.splice(i, 1);
        tile.batch = batch;
        batch.tiles.push(tile);
      }
      batches.add(batch);
      const byID = new Map(batch.tiles.map(t => [t.item.id, t]));
      thumbnails(device.id, [...byID.keys()], batch.controller.signal, (id, bytes) => {
        const tile = byID.get(id);
        if (!tile.node.isConnected) return;
        if (!bytes.length) return placeholder(tile);
        const image = new Image();
        image.alt = '';
        image.draggable = false;
        image.onerror = () => placeholder(tile);
        image.src = tile.url = URL.createObjectURL(new Blob([bytes], { type: 'image/jpeg' }));
        tile.node.replaceChildren(image);
        tile.complete = true;
      }).catch(error => {
        if (batch.controller.signal.aborted) return;
        for (const tile of batch.tiles) if (!tile.complete) placeholder(tile);
        report(device, error);
      }).finally(() => {
        batches.delete(batch);
        for (const tile of batch.tiles) tile.batch = null;
        schedule();
      });
    }
  }

  timeline.addEventListener('change', () => {
    const target = months.find(m => m.month === timeline.value);
    if (target) scroll.scrollTop = target.top;
  });
  scroll.addEventListener('scroll', schedule);
  new ResizeObserver(layout).observe(scroll);
  nodi.window.subscribe(visible => {
    if (!visible) clear();
    else schedule();
  });
  return {
    set,
    pause() { paused = true; clear(); },
    resume(month, i) {
      paused = false;
      layout();
      const m = months.find(m => m.month === month);
      if (m) {
        const y = m.top + header + Math.floor(i / columns) * pitch;
        if (y < scroll.scrollTop || y + pitch > scroll.scrollTop + scroll.clientHeight) {
          scroll.scrollTop = y - (scroll.clientHeight - pitch) / 2;
        }
      }
      nodi.window.focus(scroll);
    },
  };
}
