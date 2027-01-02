import { ErrorCode } from '/sdk/nodi.js';
import { byDevice, calendar, groups, steps, triggers } from '../backend/model.js';
import { nodi, $, el, icon, iconButton, block, button, dropdown, field, menu, notifyError, online } from './common.js';
import { browse } from './picker.js';
import { reorder } from './reorder.js';

const icons = { command: 'terminal', copy: 'copy', notify: 'bell', wait: 'clock' };
const days = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const units = ['seconds', 'minutes', 'hours', 'days'];
const labels = { ...triggers, interval: 'Repeat at intervals' };

export function editor(draft, devices, changed) {
  const config = draft.config;
  const root = $('editor');
  const channels = new Map();

  function device(label, current, choose, omit) {
    const options = devices.filter(d => d.id !== omit)
      .map(d => [d.id, d.name + (d.self ? ' (This device)' : d.online ? '' : ' (Offline)')]);
    if (!current) options.unshift(['', 'Choose a device']);
    else if (!options.some(([id]) => id === current)) options.unshift([current, 'Unavailable device']);
    return dropdown(label, options, current, id => { choose(id); changed(); });
  }

  function input(item, key, label, attrs = {}, rows = 0) {
    const control = el(rows ? 'ui-textarea' : 'ui-input', { 'aria-label': label, ...attrs });
    if (rows) control.rows = rows;
    control.value = item[key];
    control.addEventListener('input', () => {
      item[key] = attrs.type === 'number' ? Number(control.value) : control.value;
      changed();
    });
    return control;
  }

  function period(item, interval) {
    const amount = input(item, 'amount', 'Duration', { type: 'number', min: 1, step: 1 });
    const options = units.slice(interval ? 1 : 0, interval ? 4 : 3).map(u => [u, u]);
    const unit = dropdown('Unit', options, item.unit, value => { item.unit = value; changed(); });
    return block('period', amount, unit);
  }

  function triggerCard(t) {
    const remove = iconButton('x', 'Remove trigger', () => {
      config.triggers.splice(config.triggers.indexOf(t), 1);
      triggerList();
      changed();
    });
    const row = block('row trigger', el('strong', {}, triggers[t.type]));
    if (byDevice(t)) {
      row.append(device('Trigger device', t.device, id => { t.device = id; }, draft.host));
    } else if (calendar(t)) {
      row.append(input(t, 'at', 'Time', { type: 'time' }));
    } else row.append(period(t, true));
    row.append(remove);
    const card = block('trigger-card', row);
    if (t.type === 'weekly') {
      const week = block('week');
      for (const day of [1, 2, 3, 4, 5, 6, 0]) {
        const check = el('ui-checkbox', { checked: t.days.includes(day) }, days[day]);
        check.addEventListener('change', () => {
          if (check.checked) t.days.push(day);
          else t.days = t.days.filter(d => d !== day);
          changed();
        });
        week.append(check);
      }
      card.append(week);
    }
    return card;
  }

  const conditions = block('stack');
  function triggerList() {
    conditions.replaceChildren(...config.triggers.map(triggerCard));
    if (!config.triggers.length) conditions.append(el('small', {}, 'Runs manually.'));
    if (config.triggers.some(calendar)) conditions.append(el('small', {}, 'Time zone · ' + draft.zone));
  }

  function addTrigger(type) {
    const trigger = { type };
    if (calendar(trigger)) trigger.at = '09:00';
    if (type === 'weekly') trigger.days = [1, 2, 3, 4, 5];
    if (type === 'interval') Object.assign(trigger, { unit: 'minutes', amount: 15 });
    if (byDevice(trigger)) trigger.device = devices.find(d => d.id !== draft.host)?.id || '';
    config.triggers.push(trigger);
    changed();
    triggerList();
    conditions.children[config.triggers.length - 1].scrollIntoView({ block: 'nearest' });
  }

  function path(side, target) {
    const label = target ? 'To folder' : 'From';
    const control = input(side, 'path', label, { placeholder: target ? 'Folder path' : 'File or folder path' });
    const pick = iconButton('folder-open', 'Browse', () => browse(side.device, target, value => {
      control.value = side.path = value;
      changed();
    }));
    return field(label, block('paths',
      device(label + ' device', side.device, id => {
        side.device = id;
        control.value = side.path = '';
      }),
      block('row', control, pick)));
  }

  function queryChannels(device, prompt = false) {
    if (prompt || !channels.has(device)) channels.set(device, nodi.devices.call({
      device, capability: 'plugin.nodihq.notify', version: 1, operation: 'channels', input: {}, prompt,
    }));
    return channels.get(device);
  }

  function notifyOptions(step) {
    const options = block('stack');
    let request = 0;
    async function load(prompt = false) {
      const number = ++request;
      options.replaceChildren(el('small', {}, 'Loading channels…'));
      try {
        const result = await queryChannels(step.device, prompt);
        if (number !== request) return;
        options.replaceChildren();
        const choices = [['', 'Default channel']];
        for (const c of result.channels) choices.push([c.id, c.name + (c.default ? ' (default)' : '')]);
        if (step.channel && !choices.some(([id]) => id === step.channel)) choices.push([step.channel, 'Missing channel']);
        options.append(field('Channel', dropdown('Channel', choices, step.channel, value => {
          step.channel = value;
          changed();
        })));
        if (choices.length === 1) options.append(el('small', {}, 'Add a channel in Notify on this device.'));
      } catch (error) {
        if (number !== request) return;
        options.replaceChildren();
        const login = error.code === ErrorCode.CANCELED || error.code === ErrorCode.DENIED && !prompt;
        const retry = button(login ? 'Admin login' : 'Try again', () => load(true), { size: 'small', slot: 'actions' });
        const text = login ? 'Sign in as admin to load Notify channels.' : notifyError(error);
        options.append(el('ui-banner', { variant: 'caution' }, text, retry));
      }
      if (step.device !== draft.host) {
        const host = devices.find(d => d.id === draft.host);
        options.append(el('small', {}, 'Sending requires an admin login on ' + (host?.name || 'the device running this shortcut') + '.'));
      }
    }
    load();
    return block('pair', field('Send from', device('Send from', step.device, id => {
      step.device = id;
      step.followHost = false;
      step.channel = '';
      load(true);
    })), options);
  }

  function notification(step) {
    if (step.via !== 'notify') step.via = 'nodi';
    const settings = block('stack');
    function update() {
      settings.replaceChildren(step.via === 'notify' ? notifyOptions(step) :
        el('small', {}, 'Every device’s control panel shows the title and message on one line. Nodi shortens it to 200 characters if needed.'));
    }
    const via = dropdown('Send with', [['nodi', 'Nodi'], ['notify', 'Notify']], step.via, value => {
      step.via = value;
      if (value === 'notify') Object.assign(step, { device: draft.host, followHost: true, channel: '' });
      update();
      changed();
    });
    update();
    return [
      field('Send with', via), settings,
      field('Title', input(step, 'title', 'Title', { maxlength: 200 })),
      field('Message', input(step, 'text', 'Message', { maxlength: 16384 }, 3)),
      el('small', {}, 'Use {{shortcut}}, {{output}} or {{error}} in the title and message.'),
    ];
  }

  function controls(step) {
    switch (step.type) {
      case 'command': return [
        field('Device', device('Device', step.device, id => { step.device = id; })),
        input(step, 'command', 'Command', { class: 'command', spellcheck: 'false', placeholder: 'Enter a command' }, 3),
      ];
      case 'copy': return [
        path(step.from, false), path(step.to, true),
        field('If a file exists', dropdown('If a file exists', [['skip', 'Skip'], ['replace', 'Replace']],
          step.replace ? 'replace' : 'skip', value => { step.replace = value === 'replace'; changed(); })),
      ];
      case 'notify': return notification(step);
      case 'wait': return [period(step, false)];
    }
  }

  function group(key, title) {
    const items = config[key];
    const cards = block('stack');
    const add = menu('Add step', steps, type => {
      const defaults = {
        command: { device: draft.host, command: '' },
        notify: { via: 'nodi', title: '{{shortcut}}', text: '{{output}}' },
        wait: { unit: 'seconds', amount: 5 },
        copy: { from: { device: draft.host, path: '' }, to: { device: draft.host, path: '' }, replace: false },
      };
      const step = { type, ...defaults[type] };
      items.push(step);
      const card = build(step);
      cards.append(card);
      changed();
      card.scrollIntoView({ block: 'nearest' });
    });

    function build(step) {
      const handle = iconButton('grip-vertical', 'Move step (Alt + ↑ or ↓)', () => {});
      handle.className = 'grip';
      const remove = iconButton('trash', 'Remove step', () => {
        items.splice(items.indexOf(step), 1);
        card.remove();
        changed();
      });
      const heading = block('row card-title', handle, icon(icons[step.type]), el('strong', {}, steps[step.type]), remove);
      const card = el('article', { class: 'card' }, heading, block('stack body', ...controls(step)));
      reorder(handle, card, cards, (from, to) => {
        items.splice(to, 0, items.splice(from, 1)[0]);
        cards.insertBefore(card, cards.children[to + (from < to ? 1 : 0)] || null);
        changed();
      });
      return card;
    }

    cards.append(...items.map(build));
    return block('section', block('row heading', el('h3', {}, title), add), cards);
  }

  const host = device('Runs on', draft.host, value => {
    for (const key of Object.keys(groups)) {
      for (const step of config[key]) {
        if (step.type === 'notify' && step.via === 'notify' && step.followHost) {
          step.device = value;
          step.channel = '';
        }
      }
    }
    draft.host = value;
    for (const t of config.triggers) if (byDevice(t) && t.device === value) t.device = '';
    editor(draft, devices, changed);
  });
  const name = input(config, 'name', 'Name', { placeholder: 'Shortcut name' });
  triggerList();
  root.replaceChildren(
    block('pair', field('Name', name), field('Runs on', host)),
    block('section', block('row heading', el('h3', {}, 'Triggers'), menu('Add trigger', labels, addTrigger)), conditions),
    ...Object.entries(groups).map(([key, title]) => group(key, title)),
  );
  return name;
}
