import { connect } from '/sdk/nodi.js';
import {
  PROTOCOLS,
  SIZES,
  createStore,
  defaultPortFor,
  hasControlOrSpace,
  isConnectionKey,
  isSupportedProtocol,
  makeId,
  protocolLabel,
  resolutionOf,
} from './store.js';
import { createRdpSession } from './rdp.js';
import { createVncSession } from './vnc.js';

const nodi = await connect();
const store = createStore(nodi.data);
const $ = id => document.getElementById(id);

let devices = [];
let connections = [];
let editingId = null;
let deletingConn = null;
let activeConn = null;
let activeSession = null;
let latestClipboard = '';
let hasUnreadClipboard = false;
let pendingCredsResolve = null;
let pendingVerifyResolve = null;
let lastProtocolPort = defaultPortFor('vnc');

function deviceById(id) {
  return devices.find(d => d.id === id) || null;
}

function deviceLabel(id) {
  const dev = deviceById(id);
  return dev ? dev.name : 'Unknown device';
}

function selfDeviceId() {
  return devices.find(d => d.self)?.id || devices[0]?.id || '';
}

function copyTextLocally(text) {
  if (typeof document.execCommand !== 'function') return false;
  let copied = false;
  const onCopy = event => {
    if (!event.clipboardData) return;
    event.clipboardData.setData('text/plain', text);
    event.preventDefault();
    copied = true;
  };
  document.addEventListener('copy', onCopy, true);
  try {
    const ok = document.execCommand('copy');
    return ok && copied;
  } catch {
    return false;
  } finally {
    document.removeEventListener('copy', onCopy, true);
  }
}

function updateWindowTitle() {
  if (!activeConn) {
    nodi.window.setTitle('');
    return;
  }
  const dev = deviceById(activeConn.device);
  nodi.window.setTitle(activeConn.name, dev ? { device: dev.name } : undefined);
}

function renderDevicesSelect(selectedId) {
  const select = $('field-device');
  select.replaceChildren();
  const list = [...devices].sort((a, b) => Number(b.self) - Number(a.self) || a.name.localeCompare(b.name));
  for (const dev of list) {
    const opt = document.createElement('option');
    opt.value = dev.id;
    opt.textContent = dev.name + (dev.self ? ' (This device)' : dev.online ? '' : ' (Offline)');
    select.append(opt);
  }
  if (selectedId && !list.some(d => d.id === selectedId)) {
    const missing = document.createElement('option');
    missing.value = selectedId;
    missing.textContent = 'Unavailable device';
    select.append(missing);
  }
  select.value = selectedId || selfDeviceId();
}

function renderProtocolsSelect(selected) {
  const select = $('field-protocol');
  select.replaceChildren();
  for (const proto of PROTOCOLS) {
    const opt = document.createElement('option');
    opt.value = proto.id;
    opt.textContent = proto.label;
    select.append(opt);
  }
  select.value = isSupportedProtocol(selected) ? selected : PROTOCOLS[0].id;
}

function renderConnections() {
  const list = $('conn-list');
  const empty = $('empty-state');
  const count = $('conn-count');

  count.textContent = connections.length === 0
    ? ''
    : connections.length === 1 ? '1 saved' : `${connections.length} saved`;

  if (connections.length === 0) {
    list.hidden = true;
    list.replaceChildren();
    empty.hidden = false;
    return;
  }

  empty.hidden = true;
  list.hidden = false;
  list.replaceChildren();

  for (const conn of connections) {
    const item = document.createElement('ui-list-item');
    item.interactive = true;

    const main = document.createElement('div');
    main.className = 'conn-row-main';

    const top = document.createElement('div');
    top.className = 'conn-row-top';

    const name = document.createElement('span');
    name.className = 'conn-name';
    name.textContent = conn.name;

    const protoBadge = document.createElement('ui-badge');
    protoBadge.textContent = protocolLabel(conn.protocol);

    top.append(name, protoBadge);

    const detail = document.createElement('div');
    detail.className = 'conn-detail';

    const dev = deviceById(conn.device);
    const devStatus = document.createElement('ui-status');
    if (dev?.online) {
      devStatus.setAttribute('variant', 'positive');
      devStatus.textContent = dev.name;
    } else if (dev) {
      devStatus.textContent = `${dev.name} (Offline)`;
    } else {
      devStatus.setAttribute('variant', 'caution');
      devStatus.textContent = 'Unavailable device';
    }

    const addr = document.createElement('span');
    addr.className = 'conn-addr';
    addr.textContent = `${conn.host}:${conn.port}`;

    detail.append(devStatus, addr);
    main.append(top, detail);

    const end = document.createElement('div');
    end.slot = 'end';
    end.className = 'conn-end';

    const menu = document.createElement('ui-menu-button');
    menu.setAttribute('icon', '');
    menu.setAttribute('aria-label', `Actions for ${conn.name}`);

    const icon = document.createElement('ui-icon');
    icon.setAttribute('name', 'ellipsis');

    const editItem = document.createElement('ui-menu-item');
    editItem.setAttribute('value', 'edit');
    editItem.textContent = 'Edit…';
    editItem.addEventListener('click', () => openEditor(conn));

    const deleteItem = document.createElement('ui-menu-item');
    deleteItem.setAttribute('value', 'delete');
    deleteItem.setAttribute('danger', '');
    deleteItem.textContent = 'Delete';
    deleteItem.addEventListener('click', () => openDelete(conn));

    menu.append(icon, editItem, deleteItem);
    end.append(menu);

    item.append(main, end);
    item.addEventListener('click', event => {
      if (event.target.closest('ui-menu-button, ui-menu-item, ui-button')) return;
      if (!isSupportedProtocol(conn.protocol)) {
        nodi.notices.show({
          kind: 'error',
          text: `${protocolLabel(conn.protocol)} is not supported in this version yet.`,
        });
        return;
      }
      openSession(conn);
    });

    list.append(item);
  }
}

function openEditor(conn = null) {
  editingId = conn ? conn.id : null;
  const dialog = $('editor-dialog');
  dialog.setAttribute('heading', conn ? 'Edit connection' : 'New connection');
  $('editor-error').hidden = true;
  $('editor-error').textContent = '';

  const protocol = conn?.protocol && isSupportedProtocol(conn.protocol) ? conn.protocol : PROTOCOLS[0].id;
  renderProtocolsSelect(protocol);
  renderDevicesSelect(conn?.device || selfDeviceId());

  $('field-name').value = conn ? conn.name : '';
  $('field-host').value = conn ? conn.host : 'localhost';
  const port = conn ? conn.port : defaultPortFor(protocol);
  $('field-port').value = String(port);
  lastProtocolPort = defaultPortFor(protocol);
  $('field-username').value = conn ? conn.username : '';

  dialog.showModal();
  if (nodi.window.selected) {
    nodi.window.focus($('field-name'));
  }
}

function showEditorError(text) {
  const banner = $('editor-error');
  banner.textContent = text;
  banner.hidden = false;
}

$('field-protocol').addEventListener('change', () => {
  const proto = $('field-protocol').value;
  const nextDefault = defaultPortFor(proto);
  const currentPort = Number($('field-port').value);
  if (!currentPort || currentPort === lastProtocolPort) {
    $('field-port').value = String(nextDefault);
  }
  lastProtocolPort = nextDefault;
});

$('editor-cancel').addEventListener('click', () => $('editor-dialog').close());

$('editor-form').addEventListener('submit', async event => {
  event.preventDefault();
  const name = $('field-name').value.trim();
  const protocol = $('field-protocol').value;
  const device = $('field-device').value;
  const host = $('field-host').value.trim();
  const port = Number($('field-port').value);
  const username = $('field-username').value.trim();

  if (!name) {
    showEditorError('Enter a name for this connection.');
    return;
  }
  if (!device) {
    showEditorError('Choose a Nodi device.');
    return;
  }
  if (!host || host.length > 255 || hasControlOrSpace(host)) {
    showEditorError('Enter a valid host name or IP address.');
    return;
  }
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    showEditorError('Enter a port between 1 and 65535.');
    return;
  }

  const record = {
    id: editingId || makeId(),
    name,
    protocol,
    device,
    host,
    port,
    username,
    resolution: connections.find(conn => conn.id === editingId)?.resolution,
  };

  try {
    await store.saveConnection(record);
    $('editor-dialog').close();
    await reloadConnections();
  } catch {
    showEditorError('Could not save the connection.');
  }
});

function openDelete(conn) {
  deletingConn = conn;
  $('delete-text').textContent = `Delete "${conn.name}"? This removes it from all your devices.`;
  $('delete-dialog').showModal();
}

$('delete-cancel').addEventListener('click', () => {
  deletingConn = null;
  $('delete-dialog').close();
});

$('delete-confirm').addEventListener('click', async () => {
  const target = deletingConn;
  deletingConn = null;
  $('delete-dialog').close();
  if (!target) return;
  try {
    await store.deleteConnection(target.id);
    await reloadConnections();
  } catch {
    nodi.notices.show({ kind: 'error', text: 'Could not delete the connection.' });
  }
});

// Session view and overlays

function setSessionControls(connected) {
  $('cad-btn').disabled = !connected;
  $('clipboard-btn').disabled = !connected;
  $('disconnect-btn').disabled = !connected;
  $('resolution').disabled = !connected;
  // Whether a VNC server can change its resolution is known only later.
  if (connected) renderResolutions(activeConn.protocol === 'rdp');
}

// Resolution

function renderResolutions(resizable) {
  const options = [];
  if (activeConn.protocol !== 'rdp') options.push(new Option('Same as remote', 'original'));
  if (resizable) {
    options.push(new Option('Fit to window', 'fit'), ...SIZES.map(size => new Option(size.replace('x', ' × '), size)));
  }
  $('resolution').replaceChildren(...options);
  $('resolution').value = resizable ? resolutionOf(activeConn) : 'original';
}

$('resolution').addEventListener('change', async () => {
  const session = activeSession;
  const conn = activeConn;
  if (!session?.isConnected()) return;
  session.setResolution($('resolution').value);
  conn.resolution = $('resolution').value;

  const saved = connections.find(item => item.id === conn.id);
  if (!saved) return;
  try {
    await store.saveConnection({ ...saved, resolution: conn.resolution });
    await reloadConnections();
  } catch {
    nodi.notices.show({ kind: 'error', text: 'Could not save the resolution.' });
  }
});

function updateSessionHeader() {
  if (!activeConn) return;
  $('session-title').textContent = activeConn.name;
  $('session-subtitle').textContent = `${deviceLabel(activeConn.device)} · ${activeConn.host}:${activeConn.port}`;
  updateWindowTitle();
}

function showOverlay({ icon, spinning = false, heading, message = '', actions }) {
  const overlay = $('overlay');
  const iconEl = $('overlay-icon');
  iconEl.setAttribute('name', icon);
  iconEl.classList.toggle('spinning', spinning);
  $('overlay-heading').textContent = heading;
  $('overlay-message').textContent = message;
  const actionsEl = $('overlay-actions');
  actionsEl.replaceChildren();
  for (const act of actions) {
    const btn = document.createElement('ui-button');
    if (act.variant) btn.setAttribute('variant', act.variant);
    btn.textContent = act.label;
    btn.addEventListener('click', act.onClick);
    actionsEl.append(btn);
  }
  overlay.hidden = false;
}

function hideOverlay() {
  $('overlay').hidden = true;
}

function updateClipboardDot() {
  $('clipboard-dot').hidden = !hasUnreadClipboard;
}

function cancelPendingPrompts() {
  if (pendingCredsResolve) {
    const resolve = pendingCredsResolve;
    pendingCredsResolve = null;
    $('creds-password').value = '';
    $('creds-dialog').close();
    resolve(null);
  }
  if (pendingVerifyResolve) {
    const resolve = pendingVerifyResolve;
    pendingVerifyResolve = null;
    $('verify-dialog').close();
    resolve(false);
  }
}

function promptCredentials(types, conn) {
  cancelPendingPrompts();
  return new Promise(resolve => {
    pendingCredsResolve = resolve;
    const wantsUser = types.includes('username');
    const wantsPass = types.includes('password');
    const wantsTarget = types.includes('target');

    $('creds-subtitle').textContent = `${conn.name} (${conn.host}:${conn.port})`;
    $('creds-error').hidden = true;
    $('creds-error').textContent = '';

    $('creds-user-field').hidden = !wantsUser;
    $('creds-pass-field').hidden = !wantsPass;
    $('creds-target-field').hidden = !wantsTarget;

    $('creds-username').value = conn.username || '';
    $('creds-password').value = '';
    $('creds-target').value = '';

    $('creds-dialog').showModal();
    if (nodi.window.selected) {
      if (wantsUser && !conn.username) {
        nodi.window.focus($('creds-username'));
      } else if (wantsPass) {
        nodi.window.focus($('creds-password'));
      } else if (wantsTarget) {
        nodi.window.focus($('creds-target'));
      }
    }
  });
}

$('creds-form').addEventListener('submit', event => {
  event.preventDefault();
  if (!pendingCredsResolve) return;
  const creds = {};
  if (!$('creds-user-field').hidden) {
    const user = $('creds-username').value.trim();
    if (!user) {
      $('creds-error').textContent = 'Enter a username.';
      $('creds-error').hidden = false;
      return;
    }
    creds.username = user;
  }
  if (!$('creds-pass-field').hidden) {
    creds.password = $('creds-password').value;
  }
  if (!$('creds-target-field').hidden) {
    creds.target = $('creds-target').value.trim();
  }
  $('creds-password').value = '';
  const resolve = pendingCredsResolve;
  pendingCredsResolve = null;
  $('creds-dialog').close();
  resolve(creds);
});

$('creds-cancel').addEventListener('click', () => {
  $('creds-password').value = '';
  $('creds-dialog').close();
});

$('creds-dialog').addEventListener('close', () => {
  $('creds-password').value = '';
  if (pendingCredsResolve) {
    const resolve = pendingCredsResolve;
    pendingCredsResolve = null;
    resolve(null);
  }
});

function promptVerifyServer({ status, keyType, fingerprint, previousFingerprint }, conn) {
  cancelPendingPrompts();
  return new Promise(resolve => {
    pendingVerifyResolve = resolve;
    const changed = status === 'changed';
    $('verify-dialog').setAttribute('heading', changed ? 'Server identity changed' : 'Verify server identity');
    $('verify-warning').hidden = !changed;
    $('verify-copy').textContent = changed
      ? 'Compare the fingerprint below before continuing.'
      : 'Check this server fingerprint before connecting for the first time.';
    $('verify-host').textContent = `${conn.host}:${conn.port}`;
    $('verify-type').textContent = keyType;
    $('verify-fp').textContent = fingerprint;
    $('verify-fp').setAttribute('label', changed ? 'New fingerprint' : 'Fingerprint');
    $('verify-prev').textContent = previousFingerprint || '';
    $('verify-prev').hidden = !changed;

    const acceptBtn = $('verify-accept');
    acceptBtn.textContent = changed ? 'Trust new key' : 'Trust and connect';
    acceptBtn.setAttribute('variant', changed ? 'danger' : 'primary');

    $('verify-dialog').showModal();
  });
}

$('verify-accept').addEventListener('click', () => {
  if (!pendingVerifyResolve) return;
  const resolve = pendingVerifyResolve;
  pendingVerifyResolve = null;
  $('verify-dialog').close();
  resolve(true);
});

$('verify-cancel').addEventListener('click', () => {
  $('verify-dialog').close();
});

$('verify-dialog').addEventListener('close', () => {
  if (pendingVerifyResolve) {
    const resolve = pendingVerifyResolve;
    pendingVerifyResolve = null;
    resolve(false);
  }
});

function openSession(conn) {
  if (activeSession) {
    activeSession.destroy();
    activeSession = null;
  }
  cancelPendingPrompts();

  activeConn = { ...conn };
  latestClipboard = '';
  hasUnreadClipboard = false;
  updateClipboardDot();

  $('home-view').hidden = true;
  $('session-view').hidden = false;
  $('screen').replaceChildren();
  setSessionControls(false);
  updateSessionHeader();

  showOverlay({
    icon: 'loader-circle',
    spinning: true,
    heading: `Connecting to ${conn.name}…`,
    message: `${deviceLabel(conn.device)} · ${conn.host}:${conn.port}`,
    actions: [
      {
        label: 'Cancel',
        onClick: () => {
          activeSession?.disconnect();
        },
      },
    ],
  });

  const createSession = activeConn.protocol === 'rdp' ? createRdpSession : createVncSession;
  const session = createSession({
    nodi,
    store,
    conn: activeConn,
    deviceName: deviceLabel(activeConn.device),
    target: $('screen'),
    callbacks: {
      onConnected() {
        if (activeSession !== session) return;
        hideOverlay();
        setSessionControls(true);
      },
      onResizable() {
        if (activeSession === session) renderResolutions(true);
      },
      onCredentialsRequired(types) {
        return promptCredentials(types, activeConn);
      },
      onVerifyServer(info) {
        return promptVerifyServer(info, activeConn);
      },
      onClipboard(text) {
        if (activeSession !== session) return;
        // Text that the user is writing stays. The new text shows when the dialog opens again.
        if ($('clipboard-dialog').open && $('clipboard-input').value === latestClipboard) {
          $('clipboard-input').value = text;
          $('clipboard-status').textContent = 'Received from remote desktop.';
        } else {
          hasUnreadClipboard = true;
          updateClipboardDot();
        }
        latestClipboard = text;
        // Best-effort automatic sync to the local clipboard when user activation
        // is still active (for example, immediately after Ctrl+C in the remote session).
        if (navigator.userActivation?.isActive) {
          copyTextLocally(text);
        }
      },
      onDisconnected(result) {
        if (activeSession !== session) return;
        cancelPendingPrompts();
        if ($('clipboard-dialog').open) {
          $('clipboard-dialog').close();
        }
        activeSession = null;
        setSessionControls(false);

        const iconMap = {
          disconnected: 'plug',
          canceled: 'circle-x',
          refused: 'shield',
          auth: 'key',
          lost: 'wifi-off',
          error: 'circle-alert',
        };
        const headingMap = {
          disconnected: 'Disconnected',
          canceled: 'Canceled',
          refused: 'Server not trusted',
          auth: 'Authentication failed',
          lost: 'Connection lost',
          error: 'Could not connect',
        };

        showOverlay({
          icon: iconMap[result.kind] || 'circle-alert',
          heading: result.heading || headingMap[result.kind] || 'Disconnected',
          message: result.message,
          actions: [
            {
              label: 'Reconnect',
              variant: 'primary',
              onClick: () => {
                const latest = connections.find(c => c.id === activeConn.id) || activeConn;
                openSession(latest);
              },
            },
          ],
        });
      },
    },
  });

  activeSession = session;
  session.start();
}

function returnHome() {
  cancelPendingPrompts();
  if ($('clipboard-dialog').open) {
    $('clipboard-dialog').close();
  }
  if (document.fullscreenElement) {
    document.exitFullscreen().catch(() => {});
  }
  if (activeSession) {
    activeSession.destroy();
    activeSession = null;
  }
  activeConn = null;
  $('screen').replaceChildren();
  hideOverlay();
  setSessionControls(false);
  $('session-view').hidden = true;
  $('home-view').hidden = false;
  updateWindowTitle();
}

// Toolbar actions

$('add-btn').addEventListener('click', () => openEditor(null));
$('empty-add-btn').addEventListener('click', () => openEditor(null));
$('back-btn').addEventListener('click', () => returnHome());
$('cad-btn').addEventListener('click', () => activeSession?.sendCtrlAltDel());
$('disconnect-btn').addEventListener('click', () => activeSession?.disconnect());

$('fullscreen-btn').addEventListener('click', async () => {
  try {
    if (document.fullscreenElement) {
      await document.exitFullscreen();
    } else {
      await $('session-view').requestFullscreen();
    }
  } catch {
    nodi.notices.show({ kind: 'error', text: 'Could not change fullscreen mode.' });
  }
});

document.addEventListener('fullscreenchange', () => {
  const full = Boolean(document.fullscreenElement);
  $('fullscreen-icon').setAttribute('name', full ? 'minimize-2' : 'maximize-2');
  const label = full ? 'Exit fullscreen' : 'Enter fullscreen';
  $('fullscreen-btn').setAttribute('aria-label', label);
  $('fullscreen-btn').setAttribute('title', label);
  if (activeSession?.isConnected()) {
    activeSession.focus();
  }
});

// Clipboard dialog

$('clipboard-btn').addEventListener('click', () => {
  hasUnreadClipboard = false;
  updateClipboardDot();
  $('clipboard-input').value = latestClipboard;
  $('clipboard-status').textContent = '';
  $('clipboard-dialog').showModal();
  if (nodi.window.selected) {
    nodi.window.focus($('clipboard-input'));
  }
});

$('clipboard-copy').addEventListener('click', () => {
  const text = $('clipboard-input').value;
  if (!text) {
    $('clipboard-status').textContent = 'Nothing to copy.';
    return;
  }
  if (copyTextLocally(text)) {
    $('clipboard-status').textContent = 'Copied to local clipboard.';
  } else {
    $('clipboard-status').textContent = 'Select the text and press Ctrl+C to copy.';
  }
});

function sendClipboardText() {
  const text = $('clipboard-input').value;
  latestClipboard = text;
  hasUnreadClipboard = false;
  updateClipboardDot();
  activeSession?.sendClipboard(text);
  $('clipboard-status').textContent = 'Sent to remote desktop.';
  $('clipboard-dialog').close();
}

$('clipboard-send').addEventListener('click', sendClipboardText);

$('clipboard-input').addEventListener('keydown', event => {
  if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') {
    event.preventDefault();
    sendClipboardText();
  }
});

$('clipboard-close').addEventListener('click', () => $('clipboard-dialog').close());
$('clipboard-dialog').addEventListener('close', () => {
  if (activeSession?.isConnected()) {
    activeSession.focus();
  }
});

// Clean teardown when the window is closed or unloaded
window.addEventListener('pagehide', () => {
  activeSession?.destroy();
});

window.addEventListener('beforeunload', () => {
  activeSession?.destroy();
});

// Data & device synchronization

async function reloadConnections() {
  try {
    connections = await store.listConnections();
  } catch {
    nodi.notices.show({ kind: 'error', text: 'Could not load the connections.' });
  }
  renderConnections();
}

nodi.devices.subscribe(list => {
  devices = Array.isArray(list) ? list : [];
  renderConnections();
  if ($('editor-dialog').open) {
    renderDevicesSelect($('field-device').value);
  }
  if (activeConn) {
    updateSessionHeader();
  }
});

nodi.data.subscribe(({ key }) => {
  if (isConnectionKey(key)) {
    reloadConnections();
  }
});

// Initial load
devices = await nodi.devices.list().catch(() => []);
await reloadConnections();
await nodi.ready();
