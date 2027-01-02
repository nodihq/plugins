import { ErrorCode } from '/sdk/nodi.js';

const systems = new Map([['darwin', 'macOS'], ['linux', 'Linux'], ['windows', 'Windows']]);

function infoError(code) {
  switch (code) {
    case ErrorCode.DENIED: return 'Permission denied.';
    case ErrorCode.LOGIN_REQUIRED: return 'Admin login required.';
    case ErrorCode.UNAVAILABLE: return 'Device unreachable.';
    case ErrorCode.TIMEOUT: return 'Device timed out.';
    default: return 'Could not read system information.';
  }
}

export function createDevices(nodi, choose, refresh) {
  const list = document.querySelector('#devices');
  const devices = new Map();
  let revision = 0;

  // Resolve the shell before enabling Run. A reconnect invalidates the OS.
  async function identify(device) {
    if (!device.online || device.pending || device.os) return;
    device.pending = true;
    device.error = '';
    try {
      const info = await nodi.devices.call({
        device: device.id, capability: 'system.info', version: 1, operation: 'read',
        input: {}, prompt: false,
      });
      if (systems.has(info?.os)) device.os = info.os;
      else device.error = 'Unsupported system.';
    } catch (error) {
      device.error = infoError(error.code);
    } finally {
      device.pending = false;
      if (devices.get(device.id) === device) refresh();
    }
  }

  function create(device) {
    const row = document.createElement('div');
    row.className = 'device';
    const box = document.createElement('ui-checkbox');
    const state = document.createElement('small');
    const retry = document.createElement('ui-button');
    retry.className = 'retry';
    retry.size = 'small';
    retry.textContent = 'Try again';
    retry.addEventListener('click', () => {
      void identify(device);
      refresh();
    });
    box.addEventListener('change', () => choose(device.id, box.checked));
    row.append(box, state, retry);
    list.append(row);
    return { row, box, state, retry };
  }

  function update(members) {
    revision++;
    const remaining = new Set(members.map(d => d.id));
    for (const [id, device] of devices) {
      if (remaining.has(id)) continue;
      device.row.remove();
      devices.delete(id);
    }
    for (const { id, online, name, self } of members) {
      let device = devices.get(id);
      if (!device || device.online !== online) {
        device?.row.remove();
        device = { id, online };
        Object.assign(device, create(device));
        devices.set(id, device);
      }
      device.name = name;
      device.box.textContent = name + (self ? ' (This device)' : '');
    }
    refresh();
  }

  async function load() {
    const before = revision;
    try {
      const members = await nodi.devices.list();
      if (before === revision) update(members);
    } catch {
      if (before !== revision) return;
      const notice = nodi.notices.show({
        kind: 'error', text: 'Could not reach Nodi to list devices.',
        actions: [{ label: 'Try again', run() { notice.close(); void load(); } }],
      });
    }
  }
  nodi.devices.subscribe(update);

  function show(ids, locked) {
    const selected = new Set(ids);
    const targets = [];
    for (const device of devices.values()) {
      const { id, online, box, state, retry } = device;
      box.checked = selected.has(id);
      box.disabled = locked || (!online && !box.checked);
      if (box.checked && online) {
        targets.push(device);
        if (!device.error) void identify(device);
      }
      state.textContent = !online ? 'Offline' : device.error ||
        (device.pending ? 'Checking system…' : systems.get(device.os) || '');
      state.hidden = !state.textContent;
      state.classList.toggle('error', Boolean(device.error));
      retry.hidden = !device.error;
    }
    return targets;
  }

  function get(id, retry = false) {
    const device = devices.get(id);
    if (device?.online && (retry || !device.error)) void identify(device);
    return device;
  }

  return { load, show, get };
}
