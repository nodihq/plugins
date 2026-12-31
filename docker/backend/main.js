import nodi, { ErrorCode } from 'nodi';
import { accessOff } from './shell.js';
import { DockerError, execute, query, relay } from './docker.js';

function operation(name, handler) {
  nodi.on(name, async (input, call) => {
    try {
      return await handler(input, call);
    } catch (error) {
      if (error.code === ErrorCode.SYSTEM_ACCESS_OFF) return { error: accessOff };
      if (error instanceof DockerError) return { error: error.message };
      throw error; // Preserve SDK codes, including LOGIN_REQUIRED.
    }
  });
}

const ps = ['ps', '--all', '--no-trunc'];

operation('containers', async ({ device }, call) => {
  const format = '[{{json .ID}},{{json .Names}},{{json .Image}},{{json .State}},{{json .Status}},{{json .Ports}},{{json (.Label "com.docker.compose.project")}}]';
  const rows = await query(device, ps, format, call);
  return { rows: rows.map(([id, name, image, state, status, ports, project]) =>
    ({ id, name, image, state, status, ports, project })) };
});

operation('stats', async ({ device }, call) => {
  const rows = await query(device, ['stats', '--no-stream', '--no-trunc'],
    '[{{json .ID}},{{json .CPUPerc}},{{json .MemUsage}}]', call);
  return { rows: rows.map(([id, cpu, memory]) => ({ id, cpu, memory })) };
});

// Use immutable IDs even for containers created before a tag moved. Split
// large inventories into batches that also fit the Windows command line.
async function inspect(device, kind, ids, format, call) {
  const rows = [];
  for (let i = 0; i < ids.length; i += 200) {
    rows.push(...await query(device, [kind, 'inspect'], format, call, ids.slice(i, i + 200)));
  }
  return rows;
}

async function inventory(device, call) {
  const ids = [...new Set(await query(device, ['image', 'ls', '--no-trunc'], '{{json .ID}}', call))];
  if (!ids.length) return [];
  const images = await inspect(device, 'image', ids,
    '[{{json .Id}},{{json .RepoTags}},{{json .RepoDigests}},{{json .Size}}]', call);
  const containers = await query(device, ps, '{{json .ID}}', call);
  const used = new Set(await inspect(device, 'container', containers, '{{json .Image}}', call));
  return images.map(([id, tags, digests, size]) => ({
    id, tags: (tags || []).sort(), digests: digests || [], size, used: used.has(id),
  }));
}

operation('images', async ({ device }, call) => ({ rows: await inventory(device, call) }));

operation('container', async ({ device, action, id }, call) => {
  if (!['start', 'stop', 'restart', 'rm'].includes(action)) throw new Error('Unknown action.');
  // Plain rm rejects running containers and keeps volumes.
  await execute(device, ['container', action, '--', id], call);
  return {};
});

operation('remove-images', async ({ device, images }, call) => {
  const current = new Map((await inventory(device, call)).map(row => [row.id, row]));
  const refs = [];
  for (const { id, tags } of images) {
    const row = current.get(id);
    if (!row || row.used || JSON.stringify(row.tags) !== JSON.stringify(tags)) {
      throw new DockerError('Images changed. Review the unused images again.');
    }
    // Untag extra names first. Docker refuses to remove a multiply tagged ID.
    refs.push(...row.tags.slice(1), id);
  }
  for (let i = 0; i < refs.length; i += 80) {
    await execute(device, ['image', 'rm', '--no-prune', '--', ...refs.slice(i, i + 80)], call);
  }
  return {};
});

nodi.on('logs', ({ device, id }, call) => relay({ device, id }, call));
nodi.on('run', ({ device, id, command }, call) => {
  if (!command.trim() || /[\r\n\0]/.test(command)) throw new Error('Enter one command.');
  return relay({ device, id, command }, call);
});
