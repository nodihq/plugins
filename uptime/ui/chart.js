const svg = document.querySelector('#graph');
const empty = document.querySelector('#no-data');
let series;

function shape(type, attrs, text) {
  const node = document.createElementNS('http://www.w3.org/2000/svg', type);
  for (const [name, value] of Object.entries(attrs)) node.setAttribute(name, value);
  if (text != null) node.textContent = text;
  svg.append(node);
  return node;
}

function draw() {
  const width = svg.clientWidth;
  if (!width || !series) return;
  const { points, now, days } = series;
  const start = now - days * 86400;
  const format = new Intl.DateTimeFormat(undefined, days === 1
    ? { hour: 'numeric', minute: '2-digit' }
    : { month: 'short', day: 'numeric' });
  const peak = points.reduce((v, p) => Math.max(v, p.sum / p.n), 1);
  const unit = 10 ** Math.floor(Math.log10(peak));
  const top = Math.ceil(peak / unit) * unit;
  const left = 52, right = width - 6, bottom = 126;
  const x = t => left + (right - left) * Math.max(0, (t - start) / (now - start));
  const y = ms => bottom - ms / top * (bottom - 10);
  svg.replaceChildren();
  empty.hidden = points.length > 0;
  if (!points.length) return;

  for (const ratio of [0, 0.5, 1]) {
    const v = top * ratio;
    const t = start + ratio * (now - start);
    shape('line', { x1: left, y1: y(v), x2: right, y2: y(v), class: 'grid' });
    shape('text', { x: left - 6, y: y(v) + 4, 'text-anchor': 'end' },
      v >= 1000 ? v / 1000 + ' s' : v + ' ms');
    shape('text', { x: x(t), y: 145, 'text-anchor': ratio === 0 ? 'start' : ratio === 1 ? 'end' : 'middle' },
      format.format(t * 1000));
  }

  const path = [];
  for (const p of points) {
    const ms = p.sum / p.n;
    const cmd = p.gap || !path.length ? 'M' : 'L';
    path.push(cmd + x(p.t) + ' ' + y(ms) + 'H' + x(p.end));
  }
  shape('path', { class: 'series', d: path.join(' ') });
  for (const p of points) {
    if (p.down) shape('circle', { class: 'failure', cx: x(p.end), cy: y(p.sum / p.n), r: 2.3 });
  }

  // One marker also works for dense ranges with thousands of measurements.
  const marker = shape('g', { visibility: 'hidden' });
  const dot = shape('circle', { r: 3.5, fill: 'var(--accent)' });
  const label = shape('text', { y: 12, fill: 'var(--text)', stroke: 'var(--surface)', 'stroke-width': 4, 'paint-order': 'stroke' });
  marker.append(dot, label);
  svg.onpointerleave = () => marker.setAttribute('visibility', 'hidden');
  svg.onpointermove = event => {
    const px = event.clientX - svg.getBoundingClientRect().left;
    const distance = p => Math.max(0, x(p.t) - px, px - x(p.end));
    const p = points.reduce((a, b) => distance(a) < distance(b) ? a : b);
    if (distance(p) > 14) return svg.onpointerleave();
    marker.setAttribute('visibility', 'visible');
    dot.setAttribute('cx', x(p.end));
    dot.setAttribute('cy', y(p.sum / p.n));
    label.setAttribute('x', (left + right) / 2);
    label.setAttribute('text-anchor', 'middle');
    label.textContent = new Date(p.end * 1000).toLocaleString() + ' · ' + Math.round(p.sum / p.n) + ' ms';
  };
}

new ResizeObserver(draw).observe(svg);

export function chart(data, days) {
  series = { ...data, days };
  draw();
}
