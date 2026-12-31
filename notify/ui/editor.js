const byId = id => document.getElementById(id);
const dialog = byId('editor');
const form = byId('channel-form');
const headers = byId('headers');
const template = '{"title":"{{title}}","text":"{{text}}","url":"{{url}}"}';
const saved = 'Saved · Leave blank to keep';
const ports = { TLS: '465', STARTTLS: '587', None: '25' };

function addHeader(name = '') {
  const row = byId('header-row').content.firstElementChild.cloneNode(true);
  const [key, value] = row.querySelectorAll('ui-input');
  key.value = name;
  if (name) {
    key.readOnly = true;
    value.placeholder = 'Saved';
  }
  row.querySelector('ui-button').addEventListener('click', () => row.remove());
  headers.append(row);
  return key;
}

function fields() {
  const type = byId('type').value;
  for (const section of form.querySelectorAll('section')) section.hidden = section.id !== type;
  byId('template-field').hidden = byId('method').value === 'GET';
  const plain = byId('encryption').value === 'None';
  byId('secret-field').hidden = plain;
  byId('account').disabled = plain;
  byId('from').placeholder = plain && !byId('account').value ? 'Sender address' : 'Same as account';
  byId('form-error').hidden = true;
}

function readChannel() {
  const type = byId('type').value;
  const base = { type, name: byId('name').value.trim() };
  if (!base.name) throw new Error('Enter a channel name.');
  if (type === 'bark') {
    return { ...base, server: byId('bark-server').value, key: byId('key').value };
  }
  if (type === 'email') {
    return {
      ...base,
      server: byId('smtp-server').value,
      port: Number(byId('port').value),
      encryption: byId('encryption').value,
      account: byId('account').value,
      secret: byId('secret-field').hidden ? '' : byId('secret').value,
      from: byId('from').value.trim(),
      to: byId('to').value.trim(),
    };
  }
  const values = Object.create(null);
  for (const row of headers.children) {
    const [key, value] = row.querySelectorAll('ui-input');
    const name = key.value.trim().toLowerCase();
    if (!name && !value.value) continue;
    if (!name) throw new Error('Enter a header name.');
    if (Object.hasOwn(values, name)) throw new Error('Use each header name only once.');
    values[name] = value.value;
  }
  return {
    ...base,
    address: byId('address').value,
    method: byId('method').value,
    template: byId('template').value,
    headers: values,
  };
}

export function createEditor(nodi, save) {
  let current;
  let previousEncryption;
  const errorBox = byId('form-error');

  byId('type').addEventListener('change', fields);
  byId('method').addEventListener('change', fields);
  byId('encryption').addEventListener('change', () => {
    const next = byId('encryption').value;
    if (byId('port').value === ports[previousEncryption]) byId('port').value = ports[next];
    previousEncryption = next;
    fields();
  });
  byId('add-header').addEventListener('click', () => nodi.window.focus(addHeader()));
  byId('cancel').addEventListener('click', () => dialog.close());
  dialog.addEventListener('cancel', event => {
    if (byId('save').disabled) event.preventDefault();
  });
  dialog.addEventListener('close', () => {
    form.reset();
    headers.replaceChildren();
    current = null;
  });

  form.addEventListener('submit', async event => {
    event.preventDefault();
    if (byId('save').disabled) return;
    errorBox.hidden = true;
    try {
      const input = readChannel();
      if (current.id) Object.assign(input, { id: current.id, revision: current.revision });
      form.inert = true;
      byId('save').disabled = byId('cancel').disabled = true;
      await save(current.device, input);
      dialog.close();
    } catch (error) {
      errorBox.textContent = error.message;
      errorBox.hidden = false;
      errorBox.scrollIntoView({ block: 'nearest' });
      byId('save').textContent = error.retry ? 'Try again' : 'Save';
    } finally {
      form.inert = false;
      byId('save').disabled = byId('cancel').disabled = false;
    }
  });

  return (device, channel = {}) => {
    current = { device, id: channel.id, revision: channel.revision };
    dialog.heading = channel.id ? 'Edit channel' : 'Add channel';
    byId('save').textContent = 'Save';
    byId('name').value = channel.name ?? '';
    byId('type').value = channel.type ?? 'bark';
    byId('type').disabled = Boolean(channel.id);
    byId('bark-server').value = channel.type === 'bark' ? channel.server : 'https://api.day.app';
    byId('key').placeholder = channel.hasKey ? saved : '';
    byId('address').placeholder = channel.hasAddress ? saved : 'https://';
    byId('method').value = channel.method ?? 'POST';
    byId('template').value = channel.template ?? template;
    for (const name of channel.headerNames ?? []) addHeader(name);
    byId('smtp-server').value = channel.type === 'email' ? channel.server : '';
    previousEncryption = channel.encryption ?? 'TLS';
    byId('encryption').value = previousEncryption;
    byId('port').value = String(channel.port ?? ports[previousEncryption]);
    byId('secret').placeholder = channel.hasSecret ? saved : '';
    for (const key of ['account', 'from', 'to']) byId(key).value = channel[key] ?? '';
    fields();
    dialog.showModal();
  };
}
