import nodi from 'nodi';

const timer = 'reminder';
const taskKey = /^task\.[0-9a-f]{32}$/;

function reminderText(title) {
  const prefix = 'Task due — ';
  const limit = 200 - prefix.length;
  const chars = Array.from(title.replace(/[\p{Cc}\u2028\u2029]/gu, ' '));
  if (chars.length > limit) return prefix + chars.slice(0, limit - 1).join('') + '…';
  return prefix + chars.join('');
}

async function check(call) {
  const now = Date.now();
  const last = await nodi.local.get('checked', call) ?? now;
  const keys = (await nodi.data.list(call)).filter(key => taskKey.test(key));
  const due = [];
  let next = Infinity;
  for (let i = 0; i < keys.length; i += 24) {
    const batch = keys.slice(i, i + 24);
    const tasks = await Promise.all(batch.map(key => nodi.data.get(key, call)));
    tasks.forEach((task, index) => {
      if (task?.done !== false || typeof task.title !== 'string') return;
      // Timer dates must have a four-digit year.
      if (!Number.isSafeInteger(task.at) || task.at >= Date.UTC(10000, 0, 1)) return;
      if (task.at > now) next = Math.min(next, task.at);
      else if (task.at > last) due.push({ key: batch[index], at: task.at, title: task.title });
    });
  }

  if (next === Infinity) await nodi.timers.remove(timer, call);
  else await nodi.timers.set(timer, { at: new Date(next) }, call);

  // Keep the previous checkpoint on failure. Retried notices have the same ID.
  let failed = false;
  for (const { key, at, title } of due) {
    try {
      await nodi.notices.show({
        kind: 'question', text: reminderText(title), id: key + '.' + at, window: 'main',
      }, call);
    } catch {
      failed = true;
      nodi.log('warn', 'Could not send task reminder.', call);
    }
  }
  if (!failed) await nodi.local.set('checked', now, call);
}

let queue = Promise.resolve();

function enqueue(call) {
  queue = queue.then(() => check(call)).catch(() => {
    nodi.log('warn', 'Could not check task reminders.', call);
  });
  return queue;
}

nodi.onEvent('start', enqueue);
nodi.onEvent('data', enqueue);
nodi.onTimer(timer, enqueue);
