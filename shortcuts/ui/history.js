import { groups, steps } from '../backend/model.js';
import { $, nodi, api, capability, el, block, report } from './common.js';

export const date = time => new Date(time).toLocaleString(undefined, {
  month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit',
});
export const label = value => value.charAt(0).toUpperCase() + value.slice(1);
const live = run => ['queued', 'running'].includes(run.status);
const nav = $('history');
const listPage = $('history-list');
const detailPage = $('history-detail');
const detailTitle = $('history-title');
const detailStatus = $('history-status');
const detailBody = $('history-body');

function elapsed(ms) {
  if (ms < 1000) return ms + ' ms';
  if (ms < 60000) return (ms / 1000).toFixed(1) + ' s';
  return Math.floor(ms / 60000) + ' min ' + Math.floor(ms / 1000 % 60) + ' s';
}

function status(value) {
  const variant = { succeeded: 'positive', failed: 'danger', running: 'accent', interrupted: 'caution' }[value];
  return el('ui-badge', { variant }, label(value));
}

function reason(run, devices) {
  const { type, device, at } = run.reason;
  if (device) return (devices.find(d => d.id === device)?.name || 'Device') + ' went ' + type;
  if (at) return label(type) + ' · ' + date(at);
  return 'Manual';
}

export function history(draft, devices, update) {
  let connection, view = 0, watching, closed = false;

  function stop() {
    view++;
    watching = null;
    connection?.close();
    connection = null;
  }

  function onChange(event) {
    if (event.target === nav && event.detail.name === 'list') loadList();
  }

  nav.pop();
  nav.addEventListener('change', onChange);
  listPage.replaceChildren();
  detailBody.replaceChildren();

  async function loadList() {
    stop();
    const current = view;
    if (!draft.id) {
      listPage.replaceChildren(el('ui-empty', {}, 'No runs yet.'));
      return;
    }
    try {
      const { history } = await api(draft.origin, 'history', { id: draft.id });
      if (current !== view) return;
      // Keep existing rows mounted so a refresh preserves the restored focus.
      const rows = listPage.querySelector('ui-list') || el('ui-list');
      const old = new Map([...rows.children].map(row => [row.dataset.run, row]));
      let next = rows.firstChild;
      for (const run of history) {
        const info = [reason(run, devices), run.elapsed == null ? '' : elapsed(run.elapsed)].filter(Boolean).join(' · ');
        const badge = status(run.status);
        badge.slot = 'end';
        const row = old.get(run.id) || el('ui-list-item', { interactive: true, 'data-run': run.id });
        old.delete(run.id);
        row.title = info;
        row.replaceChildren(date(run.started), el('span', { slot: 'subtitle' }, info), badge);
        row.onclick = () => open(run.id, live(run));
        if (row !== next) rows.insertBefore(row, next);
        next = row.nextSibling;
      }
      for (const row of old.values()) row.remove();
      if (!history.length) listPage.replaceChildren(el('ui-empty', {}, 'No runs yet.'));
      else if (!rows.isConnected) listPage.replaceChildren(rows);
      update(history.find(live)?.id);
    } catch (error) {
      if (current !== view) return;
      if (!listPage.querySelector('ui-list')) listPage.replaceChildren();
      report(error, () => { if (!closed && nav.current.name === 'list') loadList(); });
    }
  }

  function list() {
    if (nav.pop()) return;
    if (!listPage.firstChild) listPage.append(el('ui-empty', {}, 'Loading history…'));
    loadList();
  }

  function detail(run, progress) {
    const when = new Date(run.started).toLocaleString();
    const title = reason(run, devices);
    detailTitle.textContent = detailTitle.title = title;
    detailStatus.replaceChildren(status(run.status));
    const content = block('stack',
      el('small', {}, when + (run.elapsed == null ? '' : ' · ' + elapsed(run.elapsed))));
    if (run.note) content.append(el('small', {}, run.note));
    let group;
    for (const [index, step] of run.steps.entries()) {
      if (step.group !== group) {
        group = step.group;
        content.append(el('h3', { class: 'group' }, groups[group]));
      }
      const stepTitle = block('row card-title', el('strong', {}, steps[step.type]), status(step.status));
      if (step.elapsed != null) stepTitle.append(el('small', {}, elapsed(step.elapsed)));
      const card = block('card result', stepTitle);
      const name = id => devices.find(d => d.id === id)?.name || 'Unknown device';
      if (step.device) card.append(el('small', {}, name(step.device)));
      if (step.route) card.append(el('small', {}, step.route.map(name).join(' → ')));
      if (step.wait) card.append(el('small', {}, 'Wait for ' + elapsed(step.wait)));
      if (step.status === 'running' && progress) card.append(el('small', {}, progress));
      if (step.truncated) card.append(el('small', {}, 'Earlier output was removed.'));
      if (step.output) {
        const pre = el('pre', { 'data-step': index }, step.output);
        card.append(pre);
      }
      if (step.error) card.append(el('p', { class: 'error' }, step.error));
      content.append(card);
    }
    const pageTop = detailPage.scrollTop;
    const follow = pageTop + detailPage.clientHeight >= detailPage.scrollHeight - 24;
    const positions = [...detailBody.querySelectorAll('pre')].map(pre => ({
      index: pre.dataset.step, top: pre.scrollTop, follow: pre.scrollTop + pre.clientHeight >= pre.scrollHeight - 8,
    }));
    detailBody.replaceChildren(content);
    for (const pre of detailBody.querySelectorAll('pre')) {
      const old = positions.find(p => p.index === pre.dataset.step);
      pre.scrollTop = old && !old.follow ? old.top : pre.scrollHeight;
    }
    if (follow && live(run)) {
      // The step cards can still change height as their badges finish layout.
      requestAnimationFrame(() => {
        if (content.isConnected) detailPage.scrollTop = detailPage.scrollHeight;
      });
    } else {
      detailPage.scrollTop = pageTop;
    }
  }

  async function open(run, follow) {
    if (watching === run) return;
    stop();
    const current = view;
    const input = { id: draft.id, run };
    detailTitle.textContent = detailTitle.title = 'Run';
    detailStatus.replaceChildren();
    detailBody.replaceChildren(el('ui-empty', {}, 'Loading run…'));
    nav.push('detail');
    detailPage.scrollTop = 0;
    try {
      if (!follow) {
        const data = await api(draft.origin, 'history', input);
        if (current === view) detail(data.run);
        return;
      }
      watching = run;
      const stream = await nodi.devices.open({
        capability, device: draft.origin, version: 1, operation: 'watch', input,
      });
      if (current !== view) return stream.close();
      connection = stream;
      const decoder = new TextDecoder();
      let buffer = '', done = false;
      while (current === view) {
        const chunk = await stream.read();
        if (current !== view) return;
        if (chunk === null) break;
        buffer += decoder.decode(chunk, { stream: true });
        const lines = buffer.split('\n');
        buffer = lines.pop();
        for (const line of lines) {
          const data = JSON.parse(line);
          detail(data.run, data.progress);
          done = !live(data.run);
        }
      }
      if (current !== view) return;
      if (!done) throw new Error('The run could not be loaded.');
      update(null);
    } catch (error) {
      if (current === view) {
        detailBody.replaceChildren();
        report(error, () => { if (!closed) open(run, follow); });
      }
    } finally {
      if (current === view) stop();
    }
  }

  return {
    close() {
      closed = true;
      nav.removeEventListener('change', onChange);
      nav.window = null;
      stop();
    },
    list,
    open,
    watching: () => watching,
  };
}
