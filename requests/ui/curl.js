import {active, blank, decode, encode, pairs, readQuery, row, sensitive, variables} from './model.js';

// Tokenize only. In particular, substitutions, pipes and redirections are
// never evaluated, and @ paths are not opened when importing a command.
function words(source) {
  source = source.trim().replace(/\r\n?/g, '\n');
  const cmd = /\^["\n&|<>]/.test(source) || /^curl\.exe\b/i.test(source);
  if (cmd) {
    source = source.replace(/\^\n/g, '').replace(/\^\\\^"/g, '\\"')
      .replace(/\^([^\n])/g, '$1').replace(/%%/g, '%');
  }
  const args = [];
  let quote = '', token = '', started = false;
  for (let i = 0; i < source.length; i++) {
    const c = source[i], next = source[i + 1];
    if (!quote && /\s/.test(c)) {
      if (started) args.push(token);
      token = ''; started = false;
      continue;
    }
    if (quote !== "'" && c === '\\' && next === '\n') { i++; continue; }
    started = true;
    if (!quote && c === '$' && next === "'") { quote = '$'; i++; continue; }
    if (!quote && (c === "'" || c === '"')) { quote = c; continue; }
    if (quote === c || (quote === '$' && c === "'")) { quote = ''; continue; }
    if (c === '\\' && next && quote !== "'") {
      if (quote === '$') {
        const number = source.slice(i + 1).match(/^(x[\da-f]{1,2}|u[\da-f]{4}|U[\da-f]{8}|[0-7]{1,3})/i)?.[0];
        if (number) {
          token += String.fromCodePoint(/^\d/.test(number) ? parseInt(number, 8) : parseInt(number.slice(1), 16));
          i += number.length;
        } else {
          token += ({n: '\n', t: '\t', r: '\r', b: '\b', f: '\f', v: '\v', a: '\x07', e: '\x1b'})[next] ?? next;
          i++;
        }
        continue;
      }
      if (quote !== '"' && !cmd || '"\\$'.includes(next) || next === String.fromCharCode(96)) {
        token += next; i++; continue;
      }
    }
    token += c;
  }
  if (quote) throw Error('Close the quoted argument.');
  if (started) args.push(token);
  if (!/^curl(?:\.exe)?$/i.test(args.shift())) throw Error('Paste a curl command.');
  return args;
}

const aliases = {
  '-H': '--header', '-X': '--request', '-d': '--data', '-F': '--form', '-u': '--user', '-b': '--cookie',
  '-A': '--user-agent', '-k': '--insecure', '-L': '--location', '-G': '--get', '-I': '--head',
  '-m': '--max-time',
};
// All of curl's short options that take a value, imported or not.
const valued = /^-[AbcCdDeEFHKmoPQrtTuUwxXyYz]/;
const flags = ['--insecure', '--location', '--get', '--head', '--compressed', '--no-location'];
const options = ['--url', '--header', '--request', '--form', '--form-string', '--user', '--cookie',
  '--user-agent', '--data', '--data-raw', '--data-binary', '--data-ascii', '--data-urlencode', '--json', '--max-time'];

export function parseCurl(source) {
  const r = blank(), args = words(source), unknown = [], data = [];
  let get = false, json = false, compressed = false, method = '', file = '';
  r.follow = false;
  const header = (name, value) => r.headers.push(row(name, value));
  while (args.length) {
    let arg = args.shift();
    if (!arg.startsWith('-')) {
      if (!r.url || (!/^https?:\/\//i.test(r.url) && /^https?:\/\//i.test(arg))) r.url = arg;
      continue;
    }
    let value;
    if (arg.startsWith('--') && arg.includes('=')) {
      value = arg.slice(arg.indexOf('=') + 1);
      arg = arg.split('=')[0];
    } else if (!arg.startsWith('--') && arg.length > 2) {
      // Only options taking a value consume the rest of the cluster.
      // Unrecognized switches still leave later flags such as -L intact.
      if (valued.test(arg)) value = arg.slice(2);
      else args.unshift('-' + arg.slice(2));
      arg = arg.slice(0, 2);
    }
    const opt = aliases[arg] || arg;
    if (options.includes(opt)) {
      value ??= args.shift();
      if (value === undefined) throw Error('Missing value for ' + arg + '.');
    } else if (!flags.includes(opt)) {
      if (valued.test(arg) && value === undefined) args.shift();
      unknown.push(arg);
      continue;
    }
    switch (opt) {
      case '--url': r.url = value; break;
      case '--request': method = value; break;
      case '--head': method = 'HEAD'; break;
      case '--get': get = true; break;
      case '--location': r.follow = true; break;
      case '--no-location': r.follow = false; break;
      case '--insecure': r.insecure = true; break;
      case '--max-time': r.timeout = Number(value) || 30; break;
      case '--compressed': compressed = true; break;
      case '--cookie': header('Cookie', value); break;
      case '--user-agent': header('User-Agent', value); break;
      case '--header': {
        const i = value.indexOf(':');
        if (i > 0) header(value.slice(0, i).trim(), value.slice(i + 1).trim());
        else unknown.push(arg);
        break;
      }
      case '--user': {
        const i = value.indexOf(':');
        r.auth = {type: 'basic', user: i < 0 ? value : value.slice(0, i), value: i < 0 ? '' : value.slice(i + 1), local: false};
        break;
      }
      case '--form':
      case '--form-string': {
        const i = value.indexOf('=');
        if (i < 0) { unknown.push(arg); break; }
        r.mode = 'multipart';
        const field = row(value.slice(0, i), value.slice(i + 1));
        field.file = opt === '--form' && field.value.startsWith('@');
        if (field.file) field.value = field.value.slice(1).replace(/;(?:type|filename)=.*/i, '').replace(/^"(.*)"$/, '$1');
        r.fields.push(field);
        break;
      }
      case '--data-urlencode': {
        const i = value.indexOf('=');
        data.push(i < 0 ? encode(value) : value.slice(0, i + 1) + encode(value.slice(i + 1)));
        break;
      }
      default:
        json ||= opt === '--json';
        if (opt !== '--data-raw' && value.startsWith('@')) file = value.slice(1);
        else data.push(value);
    }
  }
  if (!r.url) throw Error('The command has no URL.');
  if (compressed && !r.headers.some(h => h.name.toLowerCase() === 'accept-encoding')) {
    header('Accept-Encoding', 'gzip');
  }
  const userInfo = r.url.match(/^(https?:\/\/)([^/?#@]*)@/i);
  if (userInfo) {
    const [user, ...rest] = userInfo[2].split(':');
    r.auth = {type: 'basic', user: decode(user), value: decode(rest.join(':')), local: false};
    r.url = userInfo[1] + r.url.slice(userInfo[0].length);
  }
  const find = name => r.headers.find(h => h.name.toLowerCase() === name)?.value;
  if (json) {
    if (!find('accept')) header('Accept', 'application/json');
    if (!find('content-type')) header('Content-Type', 'application/json');
  }
  const type = find('content-type') ?? '';
  const body = data.join(json ? '' : '&');
  if (get && body) {
    const [base, ...hash] = r.url.split('#');
    r.url = base + (base.includes('?') ? '&' : '?') + body + (hash.length ? '#' + hash.join('#') : '');
  } else if (file) {
    r.mode = 'file'; r.body = file;
  } else if (data.length && !get) {
    if (json || /json/i.test(type) || (!type && /^[\s]*[[{]/.test(body))) r.mode = 'json';
    else if (/x-www-form-urlencoded/i.test(type) || (!type && body.includes('='))) r.mode = 'form';
    else r.mode = 'text';
    if (r.mode === 'form') r.fields = pairs(body);
    else r.body = body;
    if (!type && r.mode === 'text') header('Content-Type', 'application/x-www-form-urlencoded');
  }
  r.method = method || (get || r.mode === 'none' ? 'GET' : 'POST');
  readQuery(r);
  return {request: r, unknown: [...new Set(unknown)]};
}

function quote(text) { return "'" + text.replaceAll("'", "'\\''") + "'"; }
function mask(value, fallback) {
  return /^\{\{[^{}]+\}\}$/.test(value) ? value : '{{' + fallback + '}}';
}
export function asCurl(r, env) {
  const {resolve, address} = variables(env, null);
  const url = address(r.url).replace(/^(https?:\/\/)[^/?#]*@/i, '$1{{user}}:{{basic_secret}}@');
  const args = ['curl', '-X', quote(r.method), '--url', quote(url)];
  if (r.follow) args.push('-L');
  if (r.insecure) args.push('-k');
  args.push('--max-time', String(r.timeout));
  let hasType = false;
  for (const h of active(r.headers)) {
    const name = resolve(h.name);
    if (name.toLowerCase() === 'accept-encoding') args.push('--compressed');
    if (name.toLowerCase() === 'content-type') {
      if (r.mode === 'multipart') continue;
      hasType = true;
    }
    const value = sensitive(h.name) ? mask(h.value, name.toLowerCase().replace(/\W/g, '_')) : resolve(h.value);
    args.push('-H', quote(name + ': ' + value));
  }
  if (r.auth.type === 'basic') args.push('-u', quote(mask(r.auth.user, 'username') + ':' + mask(r.auth.value, 'basic_secret')));
  if (r.auth.type === 'bearer') args.push('-H', quote('Authorization: Bearer ' + mask(r.auth.value, 'token')));
  const contentType = {json: 'application/json', text: 'text/plain; charset=utf-8', file: 'application/octet-stream'}[r.mode];
  if (!hasType && contentType) args.push('-H', quote('Content-Type: ' + contentType));
  if (r.mode === 'file') args.push('--data-binary', quote(r.dropped ? '@-' : '@' + resolve(r.body)));
  if (['text', 'json'].includes(r.mode)) args.push('--data-raw', quote(resolve(r.body)));
  if (r.mode === 'form') args.push('--data-raw', quote(active(r.fields).map(f => encode(resolve(f.name)) + '=' + encode(resolve(f.value))).join('&')));
  if (r.mode === 'multipart') for (const f of active(r.fields)) {
    args.push(f.file ? '-F' : '--form-string', quote(resolve(f.name) + '=' + (f.file ? '@' : '') + resolve(f.value)));
  }
  return args.join(' ');
}
