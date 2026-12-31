import { connect, ErrorCode } from '/sdk/nodi.js';
import { createErrors } from '../backend/model.js';

export const { errorText, notifyError } = createErrors(ErrorCode);

export const nodi = await connect();
export const $ = id => document.getElementById(id);
export const capability = 'plugin.nodihq.shortcuts';

export function el(tag, attrs = {}, ...children) {
  const element = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (value !== false && value != null) element.setAttribute(key, value === true ? '' : value);
  }
  element.append(...children);
  return element;
}

export const block = (name, ...children) => el('div', { class: name }, ...children);
export const field = (label, ...controls) => el('ui-field', { label }, ...controls);
export const icon = name => el('ui-icon', { name });
export function button(text, fn, attrs) {
  const result = el('ui-button', attrs, text);
  result.addEventListener('click', fn);
  return result;
}

export function iconButton(name, label, fn) {
  return button(icon(name), fn, { variant: 'text', icon: true, 'aria-label': label, title: label });
}

export function dropdown(label, options, value, change) {
  const select = el('ui-select', { 'aria-label': label });
  for (const [key, title] of options) select.append(el('option', { value: key }, title));
  select.value = value;
  select.addEventListener('change', () => change(select.value));
  return select;
}

export function menu(label, choices, choose) {
  const menu = el('ui-menu-button', { size: 'small' }, label);
  for (const [value, title] of Object.entries(choices)) {
    const option = el('ui-menu-item', { value }, title);
    option.addEventListener('click', () => choose(value));
    menu.append(option);
  }
  return menu;
}

export async function api(device, operation, input = {}, prompt = true) {
  const result = await nodi.devices.call({ device, capability, version: 1, operation, input, prompt });
  if (result.problem) throw new Error(result.problem);
  return result;
}

export function report(error, retry) {
  const actions = [];
  if (retry && error.code) actions.push({ label: 'Try again', run: () => { notice.close(); retry(); } });
  const text = error.code === ErrorCode.NOT_FOUND ? 'Shortcuts is unavailable on this device.' : errorText(error);
  const notice = nodi.notices.show({ kind: 'error', text, actions });
}

export const online = d => d.self || d.online;
export const localZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
const zoneCache = new Map();

// Sample the saved zone even when the editor is opened in another time zone.
export function zoneTable(name) {
  if (zoneCache.has(name)) return zoneCache.get(name);
  const format = new Intl.DateTimeFormat('en-US', { timeZone: name, timeZoneName: 'longOffset' });
  function offset(at) {
    const text = format.formatToParts(at).find(p => p.type === 'timeZoneName').value;
    if (text === 'GMT') return 0;
    return (text[3] === '-' ? -1 : 1) * (Number(text.slice(4, 6)) * 60 + Number(text.slice(7)));
  }
  const day = 86400000;
  const start = Math.floor(Date.now() / day) * day - 2 * day;
  const offsets = [[start, offset(start)]];
  for (let at = start + day; at < start + 736 * day; at += day) {
    const current = offset(at);
    if (current === offsets.at(-1)[1]) continue;
    let low = at - day, high = at;
    while (high - low > 60000) {
      const mid = Math.floor((low + high) / 120000) * 60000;
      if (offset(mid) === current) high = mid;
      else low = mid;
    }
    offsets.push([high, current]);
  }
  const table = { name, offsets };
  zoneCache.set(name, table);
  return table;
}
