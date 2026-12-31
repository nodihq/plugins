import { ErrorCode } from '/sdk/nodi.js';
import { $, ArchivesError, base, connectTo, item, message, part, receive, send, size, unlock } from './common.js';

const reasons = {
  windows: 'Invalid Windows filename',
  unsafe: 'Unsafe path',
  special: 'Special file',
  link: 'Unsafe or unavailable link target',
  remote: 'Links can only be extracted locally',
  occupied: 'A file or folder blocks this path',
  exists: 'Already exists',
};

function report(issues) {
  function page(start) {
    const end = Math.min(issues.length, start + 50);
    $('issues').replaceChildren(...issues.slice(start, end).map(issue => {
      const row = item(issue.name, 'unsafe');
      row.interactive = false;
      row.append(part('span', 'subtitle', (issue.type === 'failure' ? 'Failed · ' : 'Skipped · ') + reasons[issue.reason]));
      return row;
    }));
    $('issues').scrollTop = 0;
    $('issue-page').textContent = (start + 1) + '–' + end + ' of ' + issues.length;
    $('earlier').disabled = !start;
    $('later').disabled = end === issues.length;
    $('earlier').onclick = () => page(start - 50);
    $('later').onclick = () => page(end);
  }
  page(0);
  $('report').showModal();
}

export function jobs(nodi) {
  let active;
  nodi.window.onClose(() => {
    if (!active) return true;
    $('consequence').textContent = active.create ? 'The unfinished archive will be deleted.' : 'Files already extracted will be kept.';
    if (!$('confirm').open) $('confirm').showModal();
    return false;
  });
  $('quit').onclick = () => {
    active?.abort.abort();
    active?.stream?.close();
    nodi.window.remove();
  };

  async function run(spec) {
    if (active) return;
    const { device, operation, input, paths, archive } = spec;
    const create = operation === 'create';
    const abort = new AbortController();
    const job = active = { create, abort };
    let canceled = false;
    let question;
    let last = { count: 0, bytes: 0 };
    let result;
    const issues = [];
    const title = create ? 'Creating archive' : 'Extracting';
    const answer = data => send(job.stream, data).catch(() => job.stream.close());
    function cancel() {
      canceled = true;
      question?.close();
      progress.update({ text: 'Canceling…', actions: [] });
      if (job.stream) answer({ cancel: true });
      else abort.abort();
    }
    const progress = nodi.notices.show({
      kind: 'progress', text: title + '…', progress: null,
      actions: [{ label: 'Cancel', run: cancel }],
    });
    try {
      // Open the effectful call directly in the initiating click handler.
      const opening = connectTo(nodi, device, operation, input, abort.signal);
      $('app').inert = true;
      const stream = job.stream = await opening;
      if (canceled) { stream.close(); throw { code: ErrorCode.CANCELED }; }
      for (const path of paths) {
        if (canceled) break;
        await send(stream, { path });
      }
      if (!canceled) await send(stream, {});
      for await (const event of receive(stream)) {
        last = event;
        if (event.type === 'end') { result = event; break; }
        if (canceled) continue;
        if (event.type === 'skip' || event.type === 'failure') {
          issues.push(event);
        } else if (event.type === 'conflict') {
          question = nodi.notices.show({
            kind: 'question', text: 'A file with this name already exists.',
            detail: event.name, note: 'Apply to all conflicts in this extraction.',
            actions: [['Replace', 'replace'], ['Skip', 'skip'], ['Keep both', 'both']].map(([label, choice]) => ({
              label, run() { question.close(); answer({ choice }); },
            })),
          });
        } else if (event.type === 'unlock') {
          const prompt = () => {
            question?.close();
            unlock(base(archive.path), event.reason === 'incorrect', pass => {
              archive.pass = pass;
              answer({ pass });
            }, cancel);
          };
          if (nodi.window.selected && !$('confirm').open) prompt();
          else question = nodi.notices.show({ kind: 'question', text: message(ArchivesError.LOCKED), actions: [{ label: 'Unlock…', run: prompt }] });
        } else {
          progress.update({ text: title + ' · ' + size(event.bytes), detail: event.name });
        }
      }
      if (!result) throw { code: ErrorCode.UNAVAILABLE };
    } catch (error) {
      result = { ...last, reason: canceled ? ErrorCode.CANCELED : error.code || ErrorCode.FAILED,
        detail: error.code === ErrorCode.LOGIN_REQUIRED ? error.message : '' };
    } finally {
      question?.close();
      progress.close();
      if ($('confirm').open) $('confirm').close();
      if ($('unlock').open) $('unlock').close();
      job.stream?.close();
      active = null;
      $('app').inert = false;
    }
    const failed = issues.filter(e => e.type === 'failure').length;
    const skipped = issues.length - failed;
    const actions = [];
    if (issues.length) actions.push({ label: 'Details', run: () => report(issues) });
    const summary = result.count + (result.count === 1 ? ' file' : ' files') + ' · ' + size(result.bytes);
    const error = result.reason;
    const reason = error === ErrorCode.SYSTEM_ACCESS_OFF && input.remote && job.stream
      ? 'System access is off on the destination device.' : result.detail || message(error);
    const text = error ? reason : create ? 'Created ' + result.name : 'Extraction complete.';
    const detail = create && error ? (error === ErrorCode.UNAVAILABLE ? 'Check the destination folder.' : 'No archive was saved.') : summary;
    const note = [skipped && skipped + ' skipped', failed && failed + ' failed'].filter(Boolean).join(' · ');
    if (error && ![ErrorCode.CANCELED, ArchivesError.CHANGED, ArchivesError.MISSING].includes(error)) {
      actions.push({ label: 'Try again', run() { notice.close(); spec.retry(); } });
    }
    const notice = nodi.notices.show({
      kind: issues.length || (error && error !== ErrorCode.CANCELED) ? 'error' : 'done',
      text, detail, note, actions,
    });
    if (!error) spec.done?.(result.name);
  }
  return run;
}
