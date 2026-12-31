import { ErrorCode } from '/sdk/nodi.js';
import { commandFor, failure, readOutput } from './shell.js';

const limit = 1024 * 1024;
const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { ignoreBOM: true });

// The spans themselves hold the retained output. Bound each span so trimming
// a few bytes never needs to encode the entire log again.
function outputLog(card) {
  const output = card.querySelector('.output');
  const trimmed = card.querySelector('.trimmed');
  const copy = card.querySelector('.copy');
  let size = 0;
  let follow = true;
  let frame = 0;
  output.addEventListener('scroll', () => {
    follow = output.scrollHeight - output.clientHeight - output.scrollTop < 4;
  });

  return (text, error) => {
    if (!text) return;
    const length = encoder.encode(text).length;
    let span = output.lastElementChild;
    if (!span || span.classList.contains('error') !== error || span.bytes + length > 16384) {
      span = document.createElement('span');
      span.classList.toggle('error', error);
      span.bytes = 0;
      span.append(document.createTextNode(''));
      output.append(span);
    }
    span.firstChild.appendData(text);
    span.bytes += length;
    size += length;
    while (size > limit) {
      trimmed.hidden = false;
      const first = output.firstElementChild;
      let cut = size - limit;
      if (cut >= first.bytes) {
        size -= first.bytes;
        first.remove();
      } else {
        const bytes = encoder.encode(first.textContent);
        // Skip UTF-8 continuation bytes at the new start.
        while ((bytes[cut] & 0xc0) === 0x80) cut++;
        first.textContent = decoder.decode(bytes.subarray(cut));
        first.bytes -= cut;
        size -= cut;
        if (!first.bytes) first.remove();
      }
    }
    output.hidden = false;
    copy.disabled = card.querySelector('.download').disabled = false;
    if (!frame && follow) {
      frame = requestAnimationFrame(() => {
        frame = 0;
        if (follow) output.scrollTop = output.scrollHeight;
      });
    }
  };
}

// A sandboxed window cannot rely on the async clipboard API. Supply plain
// text during this copy event without moving focus or changing the selection.
function copyOutput(nodi, output) {
  let copied = false;
  function supply(event) {
    if (!event.clipboardData) return;
    event.preventDefault();
    event.clipboardData.setData('text/plain', output.textContent);
    copied = true;
  }
  document.addEventListener('copy', supply);
  try {
    copied = document.execCommand('copy') && copied;
  } catch {
    copied = false;
  } finally {
    document.removeEventListener('copy', supply);
  }
  nodi.notices.show(copied
    ? { kind: 'done', text: 'Output copied.' }
    : { kind: 'error', text: 'Could not copy output. Select the text and copy it manually.' });
}

function elapsed(start) {
  const ms = performance.now() - start;
  return ms < 1000 ? Math.round(ms) + ' ms' : (ms / 1000).toFixed(1) + ' s';
}

export function createResults(nodi, repeat, changed) {
  const results = document.querySelector('#results');
  const cards = document.querySelector('#cards');
  const stopAll = document.querySelector('#stop-all');
  const template = document.querySelector('#result');
  const active = new Map();
  const latest = new Map();

  function stop() {
    for (const job of active.values()) job.abort();
  }
  stopAll.addEventListener('click', stop);

  async function display(job, command, values) {
    const { device, controller, opening } = job;
    const card = template.content.firstElementChild.cloneNode(true);
    latest.get(device.id)?.remove();
    latest.set(device.id, card);
    cards.prepend(card);
    card.querySelector('h3').textContent = device.name;
    card.querySelector('.command-name').textContent = command.item.name;
    const status = card.querySelector('.status');
    const again = card.querySelector('.again');
    const cancel = card.querySelector('.stop');
    const append = outputLog(card);
    cancel.addEventListener('click', job.abort);
    again.addEventListener('click', event => {
      if (event.isTrusted) repeat(command, values, device.id);
    });
    card.querySelector('.copy').addEventListener('click', () => copyOutput(nodi, card.querySelector('.output')));

    card.querySelector('.download').addEventListener('click', () => {
      const name = command.item.name.slice(0, 340).toWellFormed().replace(/[\\/:*?"<>|\x00-\x1f]/g, '_') + '.txt';
      nodi.files.download({ name, content: card.querySelector('.output').textContent }).catch(error => {
        if (error.code !== ErrorCode.CANCELED) nodi.notices.show({ kind: 'error', text: 'Cannot download.' });
      });
    });

    let start = performance.now();
    try {
      job.connection = await opening;
      if (controller.signal.aborted) return;
      start = performance.now();
      status.textContent = 'Running…';
      // Send EOF immediately. A short command may already have closed stdin.
      job.connection.end().catch(() => {});
      const code = await readOutput(job.connection, append);
      status.textContent = 'Exit ' + code + ' · ' + elapsed(start);
      status.classList.add(code === 0 ? 'success' : 'error');
    } catch (error) {
      status.textContent = failure(error, Boolean(job.connection)) + ' · ' + elapsed(start);
      status.classList.add('error');
      again.textContent = 'Try again';
    } finally {
      job.connection?.close();
      if (controller.signal.aborted) {
        status.className = 'status';
        status.textContent = 'Stopped · ' + elapsed(start);
        again.textContent = 'Run again';
      }
      cancel.hidden = true;
      again.hidden = false;
      active.delete(device.id);
      stopAll.hidden = !active.size;
      changed();
    }
  }

  function start(command, values, script, devices) {
    // All opens must reach the panel in the original trusted click, before
    // waiting for a login, a stream, a data write or any other device.
    const args = new Map();
    const jobs = devices.map(device => {
      if (!args.has(device.os)) args.set(device.os, commandFor(device.os, script));
      const controller = new AbortController();
      const opening = nodi.devices.open({
        device: device.id, capability: 'system.shell', version: 1, operation: 'exec',
        input: { command: args.get(device.os) }, signal: controller.signal,
      });
      const job = { device, controller, opening, abort() {
        controller.abort();
        job.connection?.close();
      } };
      active.set(device.id, job);
      return job;
    });
    results.hidden = false;
    stopAll.hidden = false;
    for (const job of jobs.reverse()) void display(job, command, values);
    results.scrollIntoView({ block: 'start' });
    changed();
  }

  return { start, stop, active };
}
