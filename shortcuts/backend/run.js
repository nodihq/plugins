import nodi, { ErrorCode } from 'nodi';
import { createErrors, duration } from './model.js';
import { command } from './shell.js';
import { copy } from './copy.js';

const { errorText, notifyError } = createErrors(ErrorCode);

const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { ignoreBOM: true });

function tail(text, limit) {
  if (text.length * 3 <= limit) return text;
  const bytes = encoder.encode(text);
  let offset = bytes.length - limit;
  if (offset <= 0) return text;
  while ((bytes[offset] & 192) === 128) offset++;
  return decoder.decode(bytes.subarray(offset));
}

function append(result, text) {
  if (!text) return;
  const combined = result.output + text;
  result.output = tail(combined, 32768);
  if (combined.length !== result.output.length) result.truncated = true;
}

// The entire run shares a single 1 MiB local value, including JSON escaping.
export async function checkpoint(run, call) {
  const size = () => encoder.encode(JSON.stringify(run)).length;
  if (size() > 1000000) {
    const withOutput = run.steps.filter(step => step.output);
    if (!withOutput.length) throw new Error('This run is too large to save.');
    let limit = Math.floor(900000 / withOutput.length);
    do {
      for (const step of withOutput) {
        const text = tail(step.output, limit);
        if (text.length !== step.output.length) step.truncated = true;
        step.output = text;
      }
      limit = Math.floor(limit / 2);
    } while (limit && size() > 1000000);
  }
  await nodi.local.set('run.' + run.id, run, call);
}

async function notify(step, values, group, job, call) {
  const useNotify = step.via === 'notify';
  function render(text, limit) {
    const parts = [];
    let space = false, start = 0;
    function add(value) {
      for (const char of value) {
        if (!useNotify && /[\s\p{Cc}]/u.test(char)) {
          space = parts.length > 0;
          continue;
        }
        if (space) {
          parts.push(' ');
          if (parts.length === limit) return false;
          space = false;
        }
        parts.push(char);
        if (parts.length === limit) return false;
      }
      return true;
    }
    for (const match of text.matchAll(/\{\{(shortcut|output|error)\}\}/g)) {
      if (!add(text.slice(start, match.index)) || !add(values[match[1]])) return parts.join('');
      start = match.index + match[0].length;
    }
    add(text.slice(start));
    return parts.join('');
  }
  job.check();
  if (useNotify) {
    const title = render(step.title, 200).replace(/[\r\n]+/g, ' ');
    await sendWithNotify(step, { title, text: render(step.text, 16384) }, call);
  } else {
    // Keep one extra code point to tell whether the notice needs an ellipsis.
    const title = render(step.title, 201) || render('{{shortcut}}', 201) || 'Shortcut';
    const message = render(step.text, 201);
    const line = message ? title + ' — ' + message : title;
    const chars = Array.from(line);
    const text = chars.length > 200 ? chars.slice(0, 199).join('').trimEnd() + '…' : line;
    const kind = group === 'failure' ? 'error' : 'done';
    try {
      await nodi.notices.show({ kind, text, window: 'main' }, call);
    } catch (error) {
      throw new Error('Could not send the Nodi notification. ' + (error.message || error.code));
    }
  }
  job.append('Notification sent.');
}

async function sendWithNotify(step, input, call) {
  if (step.channel) input.channel = step.channel;
  try {
    await nodi.devices.call({
      device: step.device, capability: 'plugin.nodihq.notify', version: 1, operation: 'send', input,
    }, call);
  } catch (error) {
    if (error.code === ErrorCode.LOGIN_REQUIRED) {
      if (error.message) throw new Error(error.message);
      const host = (await nodi.devices.list(call)).find(d => d.self);
      throw new Error('Sign in as admin on ' + (host?.name || 'the device running this shortcut') + '.');
    }
    if (error.code === ErrorCode.NOT_FOUND && !step.channel) throw new Error('Notify or its default channel is unavailable on this device.');
    if ([ErrorCode.FAILED, ErrorCode.INVALID_INPUT, ErrorCode.NOT_FOUND].includes(error.code))
      throw new Error(error.message);
    if (error.code === ErrorCode.UNAVAILABLE) {
      const device = (await nodi.devices.list(call)).find(d => d.id === step.device);
      throw new Error(device?.online || device?.self ? error.message : 'The notification device is offline.');
    }
    throw new Error(notifyError(error));
  }
}

function wait(step, job) {
  return new Promise(resolve => {
    const timer = setTimeout(resolve, duration(step));
    job.cancel = () => { clearTimeout(timer); resolve(); };
  });
}

export function createJob(run) {
  let stop;
  const canceled = new Promise(resolve => { stop = resolve; });
  return {
    run, canceled, stopped: false, revision: 0,
    check() {
      if (this.stopped) throw new Error('Stopped.');
    },
    stop() {
      this.stopped = true;
      stop();
      this.cancel?.();
    },
  };
}

export async function execute(config, job, call) {
  const run = job.run;
  const values = { shortcut: config.name, error: '', output: '' };
  async function group(name) {
    for (const step of config[name]) {
      if (job.stopped) return;
      const result = { group: name, type: step.type, started: Date.now(), status: 'running', output: '' };
      if (step.type === 'command' || (step.type === 'notify' && step.via === 'notify')) result.device = step.device;
      if (step.type === 'copy') result.route = [step.from.device, step.to.device];
      if (step.type === 'wait') result.wait = duration(step);
      run.steps.push(result);
      job.append = text => {
        if (!job.stopped) {
          append(result, text);
          job.revision++;
        }
      };
      job.revision++;
      await checkpoint(run, call);
      if (!job.stopped) {
        try {
          const work = {
            command: () => command(step, job, call),
            copy: () => copy(step, job, call),
            wait: () => wait(step, job),
            notify: () => notify(step, values, name, job, call),
          };
          await Promise.race([work[step.type](), job.canceled]);
          result.status = 'succeeded';
        } catch (error) {
          result.status = 'failed';
          if (step.type === 'command' && error.code === ErrorCode.NOT_FOUND) result.error = 'The shell is unavailable.';
          else if (step.type === 'command' && error.code === ErrorCode.INVALID_INPUT) result.error = 'Check the command and try again.';
          else result.error = errorText(error);
        }
      }
      job.cancel = null;
      job.progress = '';
      if (job.stopped) result.status = 'stopped';
      result.elapsed = Date.now() - result.started;
      job.revision++;
      if (job.stopped) return;
      values.output = Array.from(result.output).slice(-2000).join('');
      if (result.status === 'failed') {
        if (name === 'main') values.error = result.error;
        return;
      }
    }
  }

  await group('main');
  if (!job.stopped) await group(values.error ? 'failure' : 'success');
  run.status = job.stopped ? 'stopped' : values.error ? 'failed' : 'succeeded';
}
