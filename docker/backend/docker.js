import nodi, { ErrorCode } from 'nodi';
import { accessOff, dockerError, readOutput } from './shell.js';

const executables = [
  'docker',
  '/usr/local/bin/docker',
  '/opt/homebrew/bin/docker',
  '/Applications/Docker.app/Contents/Resources/bin/docker',
];

export class DockerError extends Error {}

async function openDocker(device, args, call) {
  let missing;
  for (const program of executables) {
    try {
      return await nodi.devices.open({
        device, capability: 'system.shell', version: 1, operation: 'exec',
        input: { command: [program, ...args] },
      }, call);
    } catch (error) {
      // Only try another executable when the program never started.
      if (error.code !== ErrorCode.NOT_FOUND) throw error;
      missing = error;
    }
  }
  throw missing;
}

export async function execute(device, args, call) {
  const stream = await openDocker(device, args, call);
  try {
    await stream.end();
    const output = [];
    let errors = '';
    const exit = await readOutput(stream, (text, stderr) => {
      if (stderr) errors += text;
      else output.push(text);
    });
    if (exit !== 0) throw new DockerError(dockerError(errors));
    return output.join('').trim().split(/\r?\n/).filter(Boolean);
  } finally {
    stream.close();
  }
}

export async function query(device, args, format, call, ids = []) {
  const command = [...args, '--format', format];
  if (ids.length) command.push('--', ...ids);
  const lines = await execute(device, command, call);
  return lines.map(line => JSON.parse(line));
}

// Keep stdin open for the supervisor. Ending it stops the job even though
// killing the local Docker client alone need not stop a process in a container.
// The entire user command arrives as $1, never as part of the supervisor source.
const supervisor = `
exec 3<&0
if command -v setsid >/dev/null 2>&1; then
  setsid sh -c -- "$1" </dev/null 3<&- &
  job=$!
  target=-$job
else
  sh -c -- "$1" </dev/null 3<&- &
  job=$!
  target=$job
fi
(
  read -r stop <&3
  kill -KILL "$target" 2>/dev/null || kill -KILL "$job" 2>/dev/null
) &
watcher=$!
wait "$job"
code=$?
kill "$watcher" 2>/dev/null
exit "$code"
`;

export async function relay({ device, id, command }, call) {
  const args = command === undefined
    ? ['logs', '--tail', '500', '--follow', '--', id]
    : ['exec', '-i', '--', id, 'sh', '-c', supervisor, 'sh', command];
  let stream;
  try {
    stream = await openDocker(device, args, call);
  } catch (error) {
    if (error.code !== ErrorCode.SYSTEM_ACCESS_OFF) throw error;
    // Send stderr followed by exit code 1 in system.shell v1 format.
    const message = new TextEncoder().encode(accessOff);
    await call.write(new Uint8Array([4, 0, 0, 0, message.length, ...message, 5, 0, 0, 0, 4, 0, 0, 0, 1]));
    return;
  }
  try {
    if (command === undefined) {
      await stream.end();
    } else {
      // Stop is the only control. Never forward window bytes to the program.
      call.read().then(async () => {
        // One system.shell input frame containing a newline.
        await stream.write(new Uint8Array([1, 0, 0, 0, 1, 10]));
        await stream.end();
      }).catch(() => stream.close());
    }
    for (;;) {
      const bytes = await stream.read();
      if (bytes === null) return;
      await call.write(bytes);
    }
  } finally {
    stream.close();
  }
}
