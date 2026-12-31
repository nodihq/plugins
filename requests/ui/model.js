export const uid = () => [...crypto.getRandomValues(new Uint8Array(16))]
  .map(n => n.toString(16).padStart(2, '0')).join('');
export const validID = id => typeof id === 'string' && /^[0-9a-f]{32}$/.test(id);
export const variable = /\{\{([^{}]+)\}\}/g;
export const sensitive = name => /^(authorization|cookie|proxy-authorization)$/i.test(name.trim()) || name.includes('{{');
export const methods = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS', 'TRACE', 'CONNECT'];
export const modes = {none: 'None', json: 'JSON', form: 'Form URL encoded', multipart: 'Multipart', text: 'Text', file: 'File'};
export const authTypes = {none: 'None', bearer: 'Bearer', basic: 'Basic'};
export const row = (name = '', value = '') => ({id: uid(), name, value, enabled: true, file: false, local: false});
export const blank = () => ({
  id: uid(), name: '', group: '', method: 'GET', url: '', params: [], headers: [],
  mode: 'none', body: '', fields: [], auth: {type: 'none', user: '', value: '', local: false},
  follow: true, insecure: false, timeout: 30,
});

const strings = (...values) => values.every(v => typeof v === 'string');
const rows = list => Array.isArray(list) && list.every(r => r && validID(r.id) && strings(r.name, r.value) &&
  typeof r.enabled === 'boolean' && typeof r.file === 'boolean' && typeof r.local === 'boolean');
export function environment(e) {
  return e && validID(e.id) && strings(e.name) && e.name.trim() && Array.isArray(e.vars) &&
    e.vars.every(v => v && validID(v.id) && strings(v.name, v.value) && v.name.trim() &&
      !/[{}]/.test(v.name) && typeof v.secret === 'boolean' && (!v.secret || !v.value)) &&
    new Set(e.vars.map(v => v.name)).size === e.vars.length;
}

export function validRequest(r) {
  return r && validID(r.id) && strings(r.name, r.group, r.method, r.url, r.body, r.mode) &&
    !/[\r\n]/.test(r.url) && rows(r.params) && rows(r.headers) && rows(r.fields) &&
    r.headers.every(h => !sensitive(h.name) ? !h.local : !h.value) &&
    r.auth && strings(r.auth.type, r.auth.user) && Object.hasOwn(authTypes, r.auth.type) &&
    r.auth.value === '' && typeof r.auth.local === 'boolean' && Object.hasOwn(modes, r.mode) &&
    typeof r.follow === 'boolean' && typeof r.insecure === 'boolean' && Number.isFinite(r.timeout);
}

// Never spread an object from synchronized data into a device call.
export function publicRequest(r) {
  const publicRow = ({id, name, value, enabled, file, local}) => ({id, name, value, enabled, file, local});
  const {id, name, group, method, url, mode, body, timeout, follow, insecure} = r;
  const {type, user, local} = r.auth;
  const dropped = mode === 'file' && typeof r.dropped === 'string' ? r.dropped : '';
  return {id, name, group, method, url, mode, body: dropped ? '' : body, dropped, timeout, follow, insecure,
    headers: r.headers.map(h => sensitive(h.name) ? {...publicRow(h), value: ''} : publicRow(h)),
    params: r.params.map(publicRow), fields: r.fields.map(publicRow), auth: {type, user, local, value: ''}};
}

export function variables(e, secret = '••••') {
  const values = new Map(e?.vars.map(v => [v.name, v]));
  const missing = new Set();
  let expanded = 0;
  const resolve = (text, query = false) => text.replace(variable, (token, key) => {
    const v = values.get(key.trim());
    if (!v) { missing.add(key.trim()); return token; }
    if (v.secret) return secret ?? token;
    expanded += v.value.length;
    if (expanded > 1024 * 1024) { missing.add('expanded values exceed 1 MB'); return token; }
    return query ? encodeURIComponent(v.value).replace(/[!'()*]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase()).replace(/%20/g, '+') : v.value;
  });
  const address = text => {
    const i = text.indexOf('?');
    return i < 0 ? resolve(text) : resolve(text.slice(0, i)) + '?' + resolve(text.slice(i + 1), true);
  };
  return {missing, resolve, address};
}

export function decode(value) {
  try { return decodeURIComponent(value.replace(/\+/g, ' ')); } catch { return value; }
}
export function encode(value) {
  return value.split(/(\{\{[^{}]+\}\})/).map((s, i) => i % 2 ? s : encodeURIComponent(s)).join('');
}
export function pairs(query) {
  return query ? query.split('&').map(part => {
    const i = part.indexOf('=');
    return i < 0 ? row(decode(part)) : row(decode(part.slice(0, i)), decode(part.slice(i + 1)));
  }) : [];
}
export function readQuery(r) {
  const url = r.url.split('#')[0];
  const i = url.indexOf('?');
  r.params = [...pairs(i < 0 ? '' : url.slice(i + 1)), ...r.params.filter(p => !p.enabled)];
}
export const active = rows => rows.filter(p => p.enabled && (p.name || p.value || p.local));
export function writeQuery(r) {
  const query = active(r.params).map(p => encode(p.name) + '=' + encode(p.value)).join('&');
  const i = r.url.indexOf('#');
  r.url = r.url.split(/[?#]/)[0] + (query ? '?' + query : '') + (i < 0 ? '' : r.url.slice(i));
}

export function inspect(r, env, present) {
  const {resolve, address, missing} = variables(env);
  const url = address(r.url);
  const credentials = [];
  const visit = (text, resolved = false) => {
    if (!resolved) resolve(text);
    for (const [, name] of text.matchAll(variable)) {
      const v = env?.vars.find(v => v.name === name.trim());
      if (v?.secret && present.env && !present.env[v.id]) credentials.push(v.name);
    }
  };
  visit(r.url, true);
  for (const h of active(r.headers)) {
    visit(h.name);
    visit(h.value);
    if (sensitive(h.name) && !h.value && (!h.local || (present.req && !present.req[h.id]))) credentials.push(h.name);
  }
  if (['multipart', 'form'].includes(r.mode)) {
    for (const f of active(r.fields)) { visit(f.name); visit(f.value); }
  } else if (r.mode !== 'none') visit(r.body);
  if (r.auth.type !== 'none') {
    visit(r.auth.user);
    visit(r.auth.value);
    if (!r.auth.value && (!r.auth.local || (present.req && !present.req[r.auth.type]))) credentials.push(r.auth.type);
  }
  let error = '';
  if (/^https?:\/\/[^/?#]*@/i.test(url.trim())) error = 'Move credentials from the URL to Auth.';
  else if (missing.size) error = 'Undefined variables: ' + [...missing].join(', ');
  else if (credentials.length) error = 'Enter on this device: ' + [...new Set(credentials)].join(', ');
  else if (r.timeout <= 0 || !Number.isFinite(r.timeout)) error = 'Enter a positive timeout in seconds.';
  else if (r.mode === 'json' && !r.body.includes('{{')) error = jsonError(r.body);
  return {url, error};
}

export function jsonError(text) {
  try { JSON.parse(text); return ''; }
  catch (e) {
    const match = e.message.match(/position (\d+)/);
    const pos = match ? Number(match[1]) : text.length;
    const lines = text.slice(0, pos).split('\n');
    return 'Invalid JSON at line ' + lines.length + ', column ' + (lines.at(-1).length + 1) + '.';
  }
}

export function wire(r, env) {
  const {method, url, mode, timeout, follow, insecure} = r;
  const {type, user, value, local} = r.auth;
  return {
    scope: 'req.' + r.id, env: env ? 'env.' + env.id : '',
    vars: env?.vars.map(v => ({id: v.id, name: v.name, secret: v.secret, value: v.secret ? '' : v.value})) ?? [],
    method, url: url.trim(), mode, timeout, follow, insecure,
    body: ['text', 'json', 'file'].includes(mode) ? r.body : '',
    fields: ['form', 'multipart'].includes(mode) ? active(r.fields).map(f => ({name: f.name, value: f.value, file: f.file})) : [],
    headers: active(r.headers).map(h => ({name: h.name, value: h.value, local: h.local, id: h.id})),
    auth: {type, user: type === 'basic' ? user : '', value: type === 'none' ? '' : value, local},
  };
}
