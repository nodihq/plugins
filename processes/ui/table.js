const columns = {
  processes: [
    ['name', 'Name'], ['pid', 'PID'], ['cpu', 'CPU'], ['memory', 'Memory'],
    ['user', 'User'], ['command', 'Command line'],
  ],
  services: [
    ['name', 'Name'], ['scope', 'Scope'], ['description', 'Description'],
    ['state', 'Status'], ['startup', 'Startup'],
  ],
};

const numeric = new Set(['pid', 'cpu', 'memory']);
const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });

function format(key, value) {
  if (value == null) return '';
  if (key === 'cpu') return value.toFixed(1) + '%';
  if (key === 'memory') {
    const unit = Math.max(0, Math.min(4, Math.floor(Math.log2(value) / 10)));
    const amount = value / (1024 ** unit);
    return amount.toFixed(unit && amount < 100 ? 1 : 0) + ' ' + ['B', 'KiB', 'MiB', 'GiB', 'TiB'][unit];
  }
  if (key === 'scope') return value === 'system' ? 'System' : 'User';
  return String(value);
}

function cell(role, key) {
  const el = document.createElement('div');
  el.setAttribute('role', role);
  el.className = numeric.has(key) ? 'number' : key;
  return el;
}

export class Table {
  grid = document.querySelector('#table');
  head = document.querySelector('#head');
  body = document.querySelector('#rows');
  count = document.querySelector('#count');
  height = parseFloat(getComputedStyle(this.grid).getPropertyValue('--row'));
  sort = {
    processes: { key: 'name', direction: 1 },
    services: { key: 'name', direction: 1 },
  };
  all = [];
  rows = [];
  query = '';
  selected = null;

  constructor(nodi, onSelect, onMenu) {
    this.onSelect = onSelect;
    this.grid.addEventListener('scroll', () => this.paint());
    new ResizeObserver(() => this.paint()).observe(this.grid);
    this.body.addEventListener('click', (event) => {
      const line = event.target.closest('.line');
      if (!line) return;
      nodi.window.focus(this.grid);
      this.select(Number(line.dataset.index));
    });
    this.grid.addEventListener('keydown', (event) => {
      const next = this.nextIndex(event.key);
      if (next == null || !this.rows.length || event.target !== this.grid) return;
      event.preventDefault();
      this.select(Math.max(0, Math.min(this.rows.length - 1, next)), true);
    });
    this.grid.addEventListener('contextmenu', (event) => {
      const line = event.target.closest('#rows .line');
      if (line) this.select(Number(line.dataset.index));
      else if (event.target !== this.grid || !this.selected) return;
      event.preventDefault();
      const rect = this.grid.getBoundingClientRect();
      onMenu(event.clientX || rect.x + 12, event.clientY || rect.y + this.height);
    });
  }

  setView(view, query) {
    this.view = view;
    this.query = query;
    this.grid.classList.toggle('services', view === 'services');
    this.grid.setAttribute('aria-label', view === 'services' ? 'Services' : 'Processes');
    this.body.replaceChildren();
    this.head.replaceChildren();
    for (const [key, text] of columns[view]) {
      const header = cell('columnheader', key);
      const button = document.createElement('ui-button');
      button.variant = 'text';
      button.title = text;
      const label = document.createElement('span');
      label.textContent = text;
      label.className = 'label';
      const arrow = document.createElement('span');
      arrow.setAttribute('aria-hidden', 'true');
      button.append(label, arrow);
      button.addEventListener('click', () => {
        const sort = this.sort[view];
        sort.direction = sort.key === key ? -sort.direction : ['cpu', 'memory'].includes(key) ? -1 : 1;
        sort.key = key;
        this.headers();
        this.update(this.all);
      });
      header.append(button);
      this.head.append(header);
    }
    this.headers();
    this.update([]);
  }

  headers() {
    const sort = this.sort[this.view];
    columns[this.view].forEach(([key], index) => {
      const header = this.head.children[index];
      const active = key === sort.key;
      if (active) header.setAttribute('aria-sort', sort.direction === 1 ? 'ascending' : 'descending');
      else header.removeAttribute('aria-sort');
      header.firstChild.lastChild.textContent = active ? (sort.direction === 1 ? '↑' : '↓') : '';
    });
  }

  update(rows) {
    this.all = rows;
    const q = this.query.trim().toLowerCase();
    const { key, direction } = this.sort[this.view];
    this.rows = rows.filter((row) => !q || row.search.includes(q));
    this.rows.sort((a, b) => {
      const x = a[key], y = b[key];
      const blankX = x == null || x === '', blankY = y == null || y === '';
      if (blankX !== blankY) return blankX ? 1 : -1;
      const order = blankX ? 0 : numeric.has(key) ? x - y : collator.compare(x, y);
      return direction * order || (a.pid - b.pid || collator.compare(a.id, b.id));
    });
    const n = this.rows.length;
    this.count.textContent = (q ? n + ' of ' : '') + rows.length + ' ' + this.view;
    this.grid.setAttribute('aria-rowcount', n + 1);
    this.body.style.height = n * this.height + 'px';
    this.select(this.selected ? this.rows.findIndex(row => row.id === this.selected.id) : -1);
  }

  nextIndex(key) {
    const current = this.selected ? this.rows.indexOf(this.selected) : -1;
    const page = Math.max(1, Math.floor(this.grid.clientHeight / this.height) - 2);
    switch (key) {
      case 'ArrowDown': return current + 1;
      case 'ArrowUp': return current - 1;
      case 'PageDown': return current + page;
      case 'PageUp': return current - page;
      case 'Home': return 0;
      case 'End': return this.rows.length - 1;
    }
  }

  select(index, reveal = false) {
    this.selected = this.rows[index] ?? null;
    if (reveal) {
      const top = index * this.height;
      const bottom = top + 2 * this.height;
      if (top < this.grid.scrollTop) this.grid.scrollTop = top;
      else if (bottom > this.grid.scrollTop + this.grid.clientHeight) this.grid.scrollTop = bottom - this.grid.clientHeight;
    }
    this.paint();
    this.onSelect();
  }

  // Keep a small pool of rows. Refreshing their values never replaces the
  // scroll container or moves focus to follow a changing sort key.
  paint() {
    if (!this.view) return;
    const start = Math.max(0, Math.floor(this.grid.scrollTop / this.height) - 3);
    const end = Math.min(this.rows.length, start + Math.ceil(this.grid.clientHeight / this.height) + 6);
    this.grid.removeAttribute('aria-activedescendant');
    for (let i = start; i < end; i++) {
      let line = this.body.children[i - start];
      if (!line) {
        line = document.createElement('div');
        line.className = 'line';
        line.setAttribute('role', 'row');
        for (const [key] of columns[this.view]) {
          const el = cell('gridcell', key);
          if (key === 'state') el.append(document.createElement('ui-status'));
          line.append(el);
        }
        this.body.append(line);
      }
      const row = this.rows[i];
      line.id = 'row-' + i;
      line.dataset.index = i;
      line.style.top = i * this.height + 'px';
      line.setAttribute('aria-rowindex', i + 2);
      line.setAttribute('aria-selected', row === this.selected);
      if (row === this.selected) this.grid.setAttribute('aria-activedescendant', line.id);
      columns[this.view].forEach(([key], j) => {
        const el = line.children[j];
        const text = format(key, row[key]);
        const content = el.firstElementChild || el;
        if (content.textContent !== text) content.textContent = text;
        if (el.title !== text) el.title = text;
        if (key === 'state') {
          content.hidden = !text;
          content.variant = ['Running', 'Active'].includes(text) ? 'positive' : text === 'Failed' ? 'danger' : '';
        }
      });
    }
    while (this.body.childElementCount > Math.max(0, end - start)) this.body.lastChild.remove();
  }
}
