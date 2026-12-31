const listKey = /^list\.[0-9a-f]{32}$/;
const taskKey = /^task\.[0-9a-f]{32}$/;
const timePattern = /^([01]\d|2[0-3]):[0-5]\d$/;
const hex = value => value.toString(16).padStart(2, '0');

export function identifier() {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), hex).join('');
}

// Compare hex fractions as strings. The fixed-width ID suffix separates
// concurrent inserts into the same gap. Ending in 8 leaves room on both sides.
function rank(item) {
  return item.order + item.key.slice(5) + '8';
}

export function compare(a, b) {
  const left = rank(a);
  const right = rank(b);
  return left < right ? -1 : left > right ? 1 : 0;
}

export function between(before, after) {
  const left = before ? rank(before) : '';
  const right = after ? rank(after) : '';
  // Keep repeated appends and prepends short.
  if (!before && !after) return '8000';
  if (!after) {
    const next = parseInt(left.slice(0, 4), 16) + 1;
    if (next <= 0xffff) return next.toString(16).padStart(4, '0');
  }
  if (!before) {
    const prev = parseInt(right.slice(0, 4), 16) - 1;
    if (prev >= 0) return prev.toString(16).padStart(4, '0');
  }

  let belowRight = !after;
  let prefix = '';
  for (let i = 0; ; i++) {
    const low = parseInt(left[i] ?? '0', 16);
    const high = belowRight ? 16 : parseInt(right[i], 16);
    if (high - low > 1) return prefix + Math.floor((low + high) / 2).toString(16);
    prefix += low.toString(16);
    if (low < high) belowRight = true;
  }
}

const pad = number => String(number).padStart(2, '0');

export function localDay(date = new Date()) {
  return [String(date.getFullYear()).padStart(4, '0'), pad(date.getMonth() + 1), pad(date.getDate())].join('-');
}

function validDate(day) {
  if (typeof day !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(day) || day.startsWith('0000')) return false;
  return localDay(new Date(day + 'T12:00')) === day;
}

export function parseRecord(key, value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const { title, order, list, date, time, notes, done, at } = value;
  if (typeof title !== 'string' || !title.trim() || /[\r\n]/.test(title)) return null;
  if (typeof order !== 'string' || !/^[0-9a-f]+$/.test(order)) return null;
  if (listKey.test(key)) return { key, title, order };
  if (!taskKey.test(key) || typeof notes !== 'string' || typeof done !== 'boolean') return null;
  if (typeof list !== 'string' || (list && !listKey.test(list))) return null;
  if (date !== '' && !validDate(date)) return null;
  if (time !== '' && (!date || typeof time !== 'string' || !timePattern.test(time))) return null;
  const task = { key, title, order, list, date, time, notes, done };
  if ('at' in value) {
    if (!Number.isSafeInteger(at)) return null;
    task.at = at;
  }
  return task;
}

function reminderTime(task) {
  return new Date(task.date + 'T' + (task.time || '09:00')).getTime();
}

export function updateReminder(task) {
  const at = task.date ? reminderTime(task) : 0;
  if (at > Date.now()) task.at = at;
  else delete task.at;
}

const weekday = new Intl.DateTimeFormat('en', { weekday: 'long' });
const shortDate = new Intl.DateTimeFormat('en', { month: 'short', day: 'numeric' });
const fullDate = new Intl.DateTimeFormat('en', { month: 'short', day: 'numeric', year: 'numeric' });

export function calendar(now = new Date()) {
  const offset = days => {
    const date = new Date(now);
    date.setDate(date.getDate() + days);
    return localDay(date);
  };
  const today = offset(0);
  const tomorrow = offset(1);
  const nextWeek = offset(7);
  function label(task) {
    const day = task.date;
    let text;
    if (day === today) text = 'Today';
    else if (day === tomorrow) text = 'Tomorrow';
    else {
      const date = new Date(day + 'T12:00');
      const format = day > today && day < nextWeek ? weekday :
        date.getFullYear() === now.getFullYear() ? shortDate : fullDate;
      text = format.format(date);
    }
    return task.time ? text + ' ' + task.time : text;
  }
  function overdue(task) {
    return !task.done && (task.time ? reminderTime(task) < now.getTime() : task.date < today);
  }
  return { today, label, overdue };
}
