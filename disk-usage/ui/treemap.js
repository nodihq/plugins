// Lay out a row along the shorter edge until the next tile would make
// the worst aspect ratio in that row worse. Input is sorted by area.
function squarify(tiles, width, height) {
  let x = 0, y = 0;
  for (let i = 0; i < tiles.length;) {
    const vertical = width >= height;
    const edge = vertical ? height : width;
    let sum = 0, worst = Infinity, end = i;
    while (end < tiles.length) {
      const next = sum + tiles[end].area;
      const thickness = next / edge;
      const ratio = Math.max(tiles[i].area / thickness ** 2, thickness ** 2 / tiles[end].area);
      if (ratio > worst) break;
      worst = ratio;
      sum = next;
      end++;
    }
    const thickness = sum / edge;
    let offset = 0;
    for (; i < end; i++) {
      const tile = tiles[i];
      const length = tile.area / thickness;
      tile.x = x + (vertical ? 0 : offset);
      tile.y = y + (vertical ? offset : 0);
      tile.w = vertical ? thickness : length;
      tile.h = vertical ? length : thickness;
      offset += length;
    }
    if (vertical) {
      x += thickness;
      width -= thickness;
    } else {
      y += thickness;
      height -= thickness;
    }
  }
}

function layout(entries, width, height) {
  const total = entries.reduce((sum, e) => sum + e.size, 0);
  if (!total || !width || !height) return [];
  const scale = width * height / total;
  const tiles = [];
  let small = 0, count = 0;
  for (const entry of entries) {
    const area = entry.size * scale;
    if (area >= 144) tiles.push({ entry, area });
    else if (area > 0) {
      small += entry.size;
      count++;
    }
  }
  if (small) {
    const entry = { name: count.toLocaleString() + (count === 1 ? ' small item' : ' small items'), size: small };
    tiles.push({ entry, area: small * scale });
    tiles.sort((a, b) => b.area - a.area);
  }
  squarify(tiles, width, height);
  return tiles;
}

function label(ctx, text, width) {
  if (ctx.measureText(text).width <= width) return text;
  const chars = Array.from(text);
  let lo = 0, hi = chars.length;
  while (lo < hi) {
    const middle = Math.ceil((lo + hi) / 2);
    if (ctx.measureText(chars.slice(0, middle).join('') + '…').width > width) hi = middle - 1;
    else lo = middle;
  }
  return chars.slice(0, lo).join('') + '…';
}

export function createMap(nodi, { select, menu, bytes }) {
  const canvas = document.querySelector('canvas');
  const tooltip = document.querySelector('#tooltip');
  const empty = document.querySelector('#map-empty');
  const ctx = canvas.getContext('2d');
  const outline = document.querySelector('#outline');
  let entries = [], tiles = [], selected, hover, scheduled;

  function draw() {
    scheduled = null;
    const { clientWidth: w, clientHeight: h } = canvas;
    if (!w || !h) return;
    const ratio = window.devicePixelRatio || 1;
    canvas.width = Math.round(w * ratio);
    canvas.height = Math.round(h * ratio);
    ctx.scale(ratio, ratio);
    const dark = nodi.theme.mode === 'dark';
    const style = getComputedStyle(canvas);
    const font = style.getPropertyValue('--font');
    const palette = [222, 178, 258, 201, 35, 333, 153];
    tiles = layout(entries, w, h);
    empty.hidden = tiles.length > 0;
    empty.textContent = entries.length ? 'No allocated space' : 'No files';
    for (const [index, tile] of tiles.entries()) {
      const { x, y, w, h, entry } = tile;
      const group = !entry.id;
      const hue = palette[index % palette.length];
      ctx.fillStyle = group ? (dark ? '#474950' : '#e2e3e9')
        : `hsl(${hue} ${dark ? 37 : 64}% ${(dark ? 26 : 84) + index % 3 * 3}%)`;
      ctx.fillRect(x + 1, y + 1, Math.max(0, w - 2), Math.max(0, h - 2));
      if (entry === selected) {
        ctx.strokeStyle = dark ? '#ffffff' : '#17243a';
        ctx.lineWidth = 3;
        ctx.strokeRect(x + 2, y + 2, w - 4, h - 4);
      }
      if (w < 42 || h < 24) continue;
      ctx.fillStyle = dark ? '#fff' : '#151d30';
      ctx.font = '600 13px ' + font;
      const title = (entry.id > 0 ? '▸ ' : '') + entry.name;
      ctx.fillText(label(ctx, title, w - 16), x + 8, y + 17);
      if (h >= 44) {
        ctx.font = '12px ' + font;
        const size = bytes(entry.size);
        if (ctx.measureText(size).width < w - 16) ctx.fillText(size, x + 8, y + 34);
      }
    }
  }

  function redraw() {
    if (!scheduled) scheduled = requestAnimationFrame(draw);
  }

  function hit(event) {
    const { offsetX: x, offsetY: y } = event;
    return tiles.find(t => x >= t.x && y >= t.y && x < t.x + t.w && y < t.y + t.h);
  }

  function leave() {
    hover = null;
    outline.hidden = tooltip.hidden = true;
    canvas.style.cursor = 'default';
  }

  canvas.addEventListener('pointermove', event => {
    const tile = hit(event);
    if (!tile) return leave();
    const item = tile.entry;
    if (hover !== item) {
      hover = item;
      tooltip.textContent = item.name + '\n' + bytes(item.size);
      outline.hidden = tooltip.hidden = false;
      Object.assign(outline.style, {
        left: tile.x + 'px', top: tile.y + 'px', width: tile.w + 'px', height: tile.h + 'px',
      });
      canvas.style.cursor = item.key ? 'pointer' : 'default';
    }
    const left = Math.min(event.offsetX + 12, canvas.clientWidth - tooltip.offsetWidth);
    const top = Math.min(event.offsetY + 14, canvas.clientHeight - tooltip.offsetHeight);
    tooltip.style.left = Math.max(0, left) + 'px';
    tooltip.style.top = Math.max(0, top) + 'px';
  });
  canvas.addEventListener('pointerleave', leave);
  canvas.addEventListener('click', event => {
    const item = hit(event)?.entry;
    if (item?.key) select(item);
  });
  canvas.addEventListener('contextmenu', event => {
    event.preventDefault();
    const item = hit(event)?.entry;
    if (item?.id) menu(item, event.clientX, event.clientY);
  });
  new ResizeObserver(() => { leave(); redraw(); }).observe(canvas);
  nodi.theme.subscribe(redraw);
  return (items, selection) => {
    entries = items;
    selected = selection;
    tiles = [];
    leave();
    redraw();
  };
}
