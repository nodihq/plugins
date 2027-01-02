const el = id => document.getElementById(id);
const dialog = el('editor');
const device = el('device');
const channel = el('channel');
const error = el('error');
const submit = el('save');

function validStatus(value) {
  return value.split(',').every(part => {
    const match = part.trim().match(/^([1-5]\d\d)(?:\s*-\s*([1-5]\d\d))?$/);
    return match && (!match[2] || Number(match[2]) >= Number(match[1]));
  });
}

function fail(message) {
  error.textContent = message;
  error.hidden = false;
}

export function editor({ devices, call, channels, describe, saved }) {
  let source, channelInfo, saving = false, version = 0;
  const config = () => source?.config;
  const moving = () => source && device.value !== source.device;

  function fields() {
    const tcp = el('method').value === 'tcp';
    el('port-label').hidden = !tcp;
    el('target').classList.toggle('tcp', tcp);
    el('address-label').label = tcp ? 'Host' : 'URL';
    el('address').placeholder = tcp ? 'example.com' : 'https://example.com';
    el('codes-label').hidden = el('contains-label').hidden = tcp;
    const changed = config() && (config().address !== el('address').value.trim()
      || config().method !== el('method').value || (tcp && config().port !== Number(el('port').value)));
    const warning = el('warning');
    warning.hidden = !source || !(moving() || changed);
    warning.textContent = moving() ? 'Moving starts a new history and removes the check from the original device.'
      : 'Changing the target starts a new history.';
    submit.textContent = moving() ? 'Move' : source ? 'Save' : 'Add check';
  }

  function channelHint() {
    const field = el('notify');
    if (channel.value === ':off') field.hint = '';
    else if (!channel.value) field.hint = channelInfo?.issue ? 'Install Notify for phone or email alerts.' : '';
    else if (!channelInfo) field.hint = 'Loading channels…';
    else field.hint = channelInfo.issue || 'Uses Notify on ' + devices().find(d => d.id === device.value)?.name + '.';
  }

  function showChannels(choice) {
    const list = channelInfo?.list || [];
    const options = [
      new Option('Nodi notifications', ''),
      ...list.map(c => new Option(c.name + ' · ' + c.type, c.id)),
    ];
    if (choice && choice !== ':off' && !list.some(c => c.id === choice)) {
      options.push(new Option(channelInfo ? 'Saved channel unavailable' : 'Saved channel', choice));
    }
    channel.replaceChildren(...options, new Option('Off', ':off'));
    channel.value = choice;
    channelHint();
  }

  async function loadChannels() {
    const request = ++version;
    const id = device.value;
    const current = config()?.mute ? ':off' : moving() ? '' : config()?.channel || '';
    channelInfo = null;
    showChannels(current);
    const info = await channels(id, current !== '' && current !== ':off');
    if (version !== request || !dialog.open) return;
    channelInfo = info;
    showChannels(channel.value);
  }

  el('method').addEventListener('change', fields);
  el('address').addEventListener('input', fields);
  el('port').addEventListener('input', fields);
  device.addEventListener('change', () => { fields(); loadChannels(); });
  channel.addEventListener('change', channelHint);
  el('cancel').addEventListener('click', () => dialog.close());
  dialog.addEventListener('cancel', e => { if (saving) e.preventDefault(); });
  el('settings').addEventListener('submit', async event => {
    event.preventDefault();
    if (saving) return;
    const target = device.value;
    const all = devices();
    if (source && !all.some(d => d.id === source.device && d.online)) {
      return fail('The original device is offline. Reconnect it to edit or move this check.');
    }
    if (!all.some(d => d.id === target && d.online)) return fail('Choose a device that is online.');
    const data = {
      name: el('name').value.trim(),
      method: el('method').value,
      address: el('address').value.trim(),
      minutes: Number(el('minutes').value),
      mute: channel.value === ':off',
      channel: channel.value === ':off' ? '' : channel.value,
    };
    if (!data.name) return fail('Enter a name.');
    if (!Number.isSafeInteger(data.minutes) || data.minutes < 1) return fail('Enter the interval as a whole number of minutes.');
    if (data.method === 'http') {
      if (!/^https?:\/\//i.test(data.address) || !URL.canParse(data.address)) return fail('Enter an HTTP or HTTPS URL.');
      data.codes = el('codes').value.trim() || '200-399';
      if (!validStatus(data.codes)) return fail('Enter status codes from 100 to 599.');
      data.contains = el('contains').value;
    } else {
      if (!data.address || /[\s/?#@]/.test(data.address)) return fail('Enter a host name or IP address.');
      data.port = Number(el('port').value);
      if (!Number.isInteger(data.port) || data.port < 1 || data.port > 65535) return fail('Enter a port from 1 to 65535.');
    }
    const input = { config: data };
    if (source) Object.assign(input, { id: source.id, revision: source.revision });
    if (moving()) input.moveTo = target;
    saving = submit.disabled = el('cancel').disabled = true;
    el('settings').inert = true;
    error.hidden = true;
    try {
      const result = await call(source?.device || target, 'save', input, true);
      if (result.error) return fail(result.error);
      dialog.close();
      saved(result, target, Boolean(source));
    } catch (err) {
      fail(describe(err));
      submit.textContent = 'Try again';
    } finally {
      el('settings').inert = false;
      saving = submit.disabled = el('cancel').disabled = false;
    }
  });

  return function open(item = null) {
    source = item;
    const all = devices();
    const first = all.find(d => d.self && d.online) || all.find(d => d.online);
    const s = config();
    error.hidden = true;
    dialog.heading = item ? 'Edit check' : 'New check';
    device.replaceChildren(...all.map(d => {
      const option = new Option(d.name + (d.self ? ' (This device)' : d.online ? '' : ' (Offline)'), d.id);
      option.disabled = !d.online;
      return option;
    }));
    device.value = item?.device || first?.id || '';
    el('name').value = s?.name || '';
    el('minutes').value = String(s?.minutes || 5);
    el('method').value = s?.method || 'http';
    el('address').value = s?.address || '';
    el('port').value = s?.port || '';
    el('codes').value = s?.codes || '200-399';
    el('contains').value = s?.contains || '';
    fields();
    dialog.showModal();
    loadChannels();
  };
}
