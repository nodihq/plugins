import { ErrorCode } from '/sdk/nodi.js';
import { accessOff, dockerError, readOutput } from '../backend/shell.js';
import { createOutput } from './output.js';

export function createDetail(nodi, describe, refresh) {
  const byId = id => document.getElementById(id);
  const nav = byId('nav');
  const command = byId('command');
  const find = byId('find');
  const follow = byId('follow');
  const copy = byId('copy');
  const output = createOutput(byId('output'), copy, byId('download'));
  const retry = byId('reconnect');
  const status = byId('status');
  let target;
  let active;
  let paused;
  let resumeLogs = false;

  function report(text, error = false) {
    status.textContent = text;
    status.classList.toggle('error', error);
    retry.hidden = !error;
  }

  function controls() {
    byId('run').hidden = !!active;
    byId('run').disabled = !!active || !command.value.trim();
    byId('stop').hidden = !active;
    byId('stop').disabled = !!active?.stopping;
    command.readOnly = !!active;
  }

  function setPaused(value) {
    paused = value;
    output.follow(!paused);
    follow.textContent = paused ? 'Resume scrolling' : 'Pause scrolling';
  }

  function closeStream() {
    if (!active) return;
    active.controller.abort();
    active.connection?.close();
    active = null;
  }

  async function start() {
    if (!target || active) return;
    const { device, id, logs } = target;
    const input = { device, id };
    if (!logs) {
      if (!command.value.trim()) return;
      input.command = command.value;
    }
    const task = active = { controller: new AbortController() };
    output.reset();
    output.filter(find.value);
    output.follow(!paused);
    controls();
    report(logs ? 'Connecting…' : 'Running…');
    try {
      const stream = await nodi.devices.open({
        capability: 'plugin.nodihq.docker', version: 1,
        operation: logs ? 'logs' : 'run', input, signal: task.controller.signal,
      });
      if (task !== active) {
        stream.close();
        return;
      }
      task.connection = stream;
      if (logs) report('Following logs');
      const encoder = new TextEncoder();
      const tail = new Uint8Array(4096);
      let length = 0;
      const exit = await readOutput(stream, (text, stderr) => {
        if (task !== active) return;
        if (stderr) {
          const bytes = encoder.encode(text).subarray(-tail.length);
          const drop = Math.max(0, length + bytes.length - tail.length);
          if (drop) tail.copyWithin(0, drop, length);
          length -= drop;
          tail.set(bytes, length);
          length += bytes.length;
        }
        output.append(text, stderr);
      });
      if (task !== active) return;
      // The container's own stderr shares this stream. Docker reports its error last.
      const diagnostic = new TextDecoder().decode(tail.subarray(0, length)).trimEnd().split('\n').at(-1);
      if (exit === 1 && diagnostic === accessOff) {
        report(accessOff, true);
      } else if (logs) {
        if (exit) report(dockerError(diagnostic), true);
        else report('End of logs');
      } else if (task.stopping) {
        report('Stopped · Exit code ' + exit);
      } else if (exit && /(?:exec|stat)[: ]+["']?(?:\/bin\/)?sh["']?.*(?:not found|no such file)/i.test(diagnostic)) {
        report('This container has no sh shell. Exit code ' + exit + '.', true);
      } else if (exit && /error response from daemon|cannot connect to the docker daemon|docker\.sock/i.test(diagnostic)) {
        report(dockerError(diagnostic) + ' Exit code ' + exit + '.', true);
      } else {
        report('Exit code ' + exit);
      }
    } catch (error) {
      if (task === active) {
        if (task.stopping) report('Disconnected. Check whether the command stopped.', true);
        else report(describe(error), true);
      }
    } finally {
      clearTimeout(task.stopTimer);
      task.connection?.close();
      if (task === active) {
        active = null;
        controls();
        if (!logs) refresh();
      }
    }
  }

  function leave() {
    if (!target) return;
    if (!target.logs && active?.connection) {
      // Let Docker deliver the stop signal before releasing the connection.
      if (!active.stopping) stop();
      active = null;
    } else {
      closeStream();
    }
    output.reset();
    target = null;
    resumeLogs = false;
    command.value = '';
    refresh();
  }

  nav.addEventListener('change', event => {
    if (event.target === nav && event.detail.name === 'browser') leave();
  });
  nav.window = nodi.window;
  window.addEventListener('pagehide', closeStream);
  retry.addEventListener('click', start);
  find.addEventListener('input', () => output.filter(find.value));
  follow.addEventListener('click', () => setPaused(!paused));
  byId('download').addEventListener('click', () => {
    const name = target.name.slice(0, 340).toWellFormed().replace(/[\\/:*?"<>|\x00-\x1f]/g, '_') + (target.logs ? '.log' : '.txt');
    nodi.files.download({ name, content: byId('output').textContent }).catch(error => {
      if (error.code !== ErrorCode.CANCELED) nodi.notices.show({ kind: 'error', text: 'Cannot download.' });
    });
  });
  copy.addEventListener('click', () => {
    let copied = false;
    try { copied = output.copy(); } catch { /* Clipboard access was denied. */ }
    nodi.notices.show({ kind: copied ? 'done' : 'error', text: copied ? 'Copied.' : 'Couldn’t copy the output.' });
  });
  command.addEventListener('input', controls);
  byId('run-form').addEventListener('submit', event => {
    event.preventDefault();
    start();
  });
  function stop() {
    const task = active;
    if (!task) return;
    if (!task.connection) {
      closeStream();
      controls();
      report('Stopped');
      refresh();
      return;
    }
    task.stopping = true;
    controls();
    report('Stopping…');
    task.connection.end().catch(() => task.connection.close());
    task.stopTimer = setTimeout(() => task.connection.close(), 5000);
  }
  byId('stop').addEventListener('click', stop);

  return {
    open(device, row, logs) {
      target = { device, id: row.id, name: row.name, logs };
      find.value = '';
      command.value = '';
      setPaused(false);
      const title = byId('title');
      title.textContent = title.title = row.name + (logs ? ' · Logs' : ' · Run command');
      byId('log-tools').hidden = !logs;
      byId('run-form').hidden = logs;
      controls();
      report('Ready');
      nav.push('detail');
      if (logs) start();
      else nodi.window.focus(command);
    },
    visibility(visible) {
      if (!target?.logs) return;
      if (!visible && active) {
        resumeLogs = true;
        closeStream();
      } else if (visible && resumeLogs) {
        resumeLogs = false;
        start();
      }
    },
  };
}
