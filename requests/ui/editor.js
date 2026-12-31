import {el, box, button, icon, input, field, select, check, fileDialog, nodi, $, notice} from './controls.js';
import {authTypes, modes, row, sensitive, writeQuery, jsonError} from './model.js';
import {bytes, formatJSON} from './response.js';

export function editor(tab, changed, devices, device) {
  const r = tab.request;
  const panel = $('editor');
  const redraw = () => editor(tab, changed, devices, device);
  const edit = (key, value) => { r[key] = value; changed(); };
  const pick = done => fileDialog(devices, device, (_, path) => { done(path); redraw(); });
  const stored = key => tab.present.req?.[key] ? 'Stored on this device' : 'Enter on this device';
  panel.replaceChildren();

  function rows(key, label) {
    const list = r[key];
    const multipart = key === 'fields' && r.mode === 'multipart';
    const update = () => {
      if (key === 'params') { writeQuery(r); $('url').value = r.url; }
      changed();
    };
    function add(data) {
      const line = box('pair');
      line.classList.toggle('off', !data.enabled);
      const enable = check('Include ' + label, data.enabled, v => {
        data.enabled = v;
        line.classList.toggle('off', !v);
        update();
      }, true);
      const privateField = () => key === 'headers' && sensitive(data.name);
      const name = input('Name', data.name, v => {
        const wasPrivate = privateField();
        data.name = v;
        if (privateField() !== wasPrivate) {
          if (wasPrivate) { data.value = ''; data.local = false; value.value = ''; }
          value.type = privateField() ? 'password' : 'text';
          value.placeholder = privateField() ? 'Private value' : 'Value';
        }
        update();
      });
      const placeholder = privateField() ? (data.local ? stored(data.id) : 'Private value') : data.file ? 'File path' : 'Value';
      const value = input(placeholder, data.value, v => {
        data.value = v;
        data.local = false;
        update();
      }, privateField() ? 'password' : 'text');
      line.append(enable, name);
      if (multipart) {
        line.append(select('Part type', [['text', 'Text'], ['file', 'File']], data.file ? 'file' : 'text', kind => {
          data.file = kind === 'file';
          data.value = '';
          update();
          redraw();
        }));
      }
      line.append(value);
      if (multipart && data.file) line.append(icon('folder-open', 'Choose file', () => pick(v => { data.value = v; update(); })));
      line.append(icon('x', 'Remove ' + label, () => {
        list.splice(list.indexOf(data), 1);
        update();
        redraw();
      }));
      panel.append(line);
      return name;
    }
    for (const data of list) add(data);
    const more = button('Add ' + label, () => {
      const data = row();
      list.push(data);
      const name = add(data);
      panel.append(more);
      nodi.window.focus(name);
      changed();
    }, {size: 'small'});
    panel.append(more);
  }

  if (tab.section === 'params') rows('params', 'parameter');
  if (tab.section === 'headers') rows('headers', 'header');
  if (tab.section === 'body') {
    const mode = select('Body type', Object.entries(modes), r.mode, value => {
      tab.file = null;
      r.dropped = '';
      if (value === 'file' || r.mode === 'file') r.body = '';
      if (value === 'form') r.fields = r.fields.filter(f => !f.file);
      edit('mode', value);
      redraw();
    });
    const line = box('line', mode);
    panel.append(line);
    if (['json', 'text'].includes(r.mode)) {
      const body = input('Request body', r.body, v => edit('body', v), 'area');
      panel.append(body);
      if (r.mode === 'json') line.append(button('Format', () => {
        try { body.value = formatJSON(r.body); edit('body', body.value); }
        catch (error) { notice(jsonError(r.body) || error.message, 'error'); }
      }));
    }
    if (r.mode === 'file') {
      const source = r.dropped
        ? el('span', {class: 'grow dropped'}, r.dropped, tab.file ? ' · ' + bytes(tab.file.size) : '')
        : input('File path on sending device', r.body, v => edit('body', v));
      panel.append(box('line', source, button('Choose…', () => pick(v => {
        tab.file = null;
        r.dropped = '';
        edit('body', v);
      }))));
    }
    if (['form', 'multipart'].includes(r.mode)) rows('fields', 'field');
  }
  if (tab.section === 'auth') {
    const auth = r.auth;
    panel.append(select('Authentication', Object.entries(authTypes), auth.type, type => {
      r.auth = {type, value: '', user: '', local: false};
      changed();
      redraw();
    }));
    if (auth.type === 'basic') panel.append(field('Username', input('Username', auth.user, v => { auth.user = v; changed(); })));
    if (auth.type !== 'none') {
      const label = auth.type === 'basic' ? 'Password' : 'Bearer token';
      panel.append(field(label, input(auth.local ? stored(auth.type) : label, auth.value, v => {
        auth.value = v;
        auth.local = false;
        changed();
      }, 'password')));
    }
  }
  if (tab.section === 'options') {
    panel.append(box('stack',
      check('Follow redirects', r.follow, v => edit('follow', v)),
      check('Skip certificate verification', r.insecure, v => edit('insecure', v)),
      field('Timeout for response headers (seconds)', input('Timeout', r.timeout, v => edit('timeout', Number(v)), 'number'))));
  }
}
