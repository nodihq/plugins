// RDP session controller wrapping IronRDP and NodiChannel.

import { ErrorCode } from '/sdk/nodi.js';
import { NodiChannel } from './channel.js';
import { classifyChannelEnd, classifyOpenError } from './errors.js';
import { scancode } from './scancodes.js';
import { parseSize, resolutionOf } from './store.js';

const CAPABILITY = 'plugin.nodihq.remote-desktop';
const WASM_PREFIX = 'data:application/wasm;base64,';
const PROBE_TIMEOUT = 40_000;
const RESIZE_DELAY = 300;
// IronRDP drops requests until the server is ready for them, about 5 seconds
// after connecting to Windows.
const RESIZE_TRIES = 8;
const RESIZE_RETRY = 1000;

// Numbers of IronErrorKind.
const WRONG_PASSWORD = 1;
const LOGON_FAILURE = 2;
const ACCESS_DENIED = 3;
const NEGOTIATION_FAILURE = 6;

const IS_MAC = /Mac|iPhone|iPad/.test(navigator.platform);

let ironPromise = null;

function loadIron() {
  ironPromise ??= startIron().catch(err => {
    ironPromise = null;
    throw err;
  });
  return ironPromise;
}

async function startIron() {
  const iron = await import('./vendor/iron-remote-desktop-rdp.js');
  // IronRDP fetches its WebAssembly from a data: URL, which windows may not
  // do. init() calls fetch before it returns, so the replacement is brief.
  const originalFetch = globalThis.fetch;
  let ready;
  globalThis.fetch = (url, ...rest) => {
    if (typeof url !== 'string' || !url.startsWith(WASM_PREFIX)) return originalFetch(url, ...rest);
    return Promise.resolve(Uint8Array.from(atob(url.slice(WASM_PREFIX.length)), c => c.charCodeAt(0)));
  };
  try {
    ready = iron.init('error');
  } finally {
    globalThis.fetch = originalFetch;
  }
  await ready;
  return iron;
}

/** The part of WebSocket that IronRDP uses, on top of a NodiChannel. */
class ChannelSocket extends EventTarget {
  #channel;
  #sending = Promise.resolve();

  constructor(channel) {
    super();
    this.#channel = channel;
    this.binaryType = 'arraybuffer';
    this.protocol = '';
    this.readyState = WebSocket.CONNECTING;
    channel.onopen = () => {
      this.readyState = WebSocket.OPEN;
      this.dispatchEvent(new Event('open'));
    };
    channel.onmessage = ({ data }) => this.dispatchEvent(new MessageEvent('message', { data }));
    channel.onclose = ({ code, reason, wasClean }) => {
      this.readyState = WebSocket.CLOSED;
      this.dispatchEvent(new CloseEvent('close', { code, reason, wasClean }));
    };
  }

  send(data) {
    // IronRDP sends Blobs, which are read asynchronously. Keep their order.
    this.#sending = this.#sending.then(async () => {
      this.#channel.send(data instanceof Blob ? await data.arrayBuffer() : data);
    });
  }

  close() {
    this.#channel.close();
  }
}

/** Runs connect() so that the WebSocket it creates is the given one. */
async function connectOver(socket, channel, connect) {
  const OriginalWebSocket = globalThis.WebSocket;
  const restore = () => {
    globalThis.WebSocket = OriginalWebSocket;
  };
  globalThis.WebSocket = function () {
    restore();
    queueMicrotask(() => channel.start());
    return socket;
  };
  try {
    return await connect();
  } finally {
    restore();
  }
}

function splitUsername(value) {
  const slash = value.indexOf('\\');
  if (slash < 0) return { username: value };
  return { domain: value.slice(0, slash), username: value.slice(slash + 1) };
}

/** Explains the errors that this plugin's own RDP operations return. */
function classifyServerError(err) {
  if (err?.code !== ErrorCode.FAILED) return null;
  const has = text => err.message?.includes(text);
  if (has('server certificate changed')) {
    return {
      kind: 'refused',
      heading: 'Server identity changed',
      message: 'The server identity changed while connecting. Your password was not sent.',
    };
  }
  if (has('not an RDP server')) {
    return {
      kind: 'error',
      heading: 'Not an RDP server',
      message: 'The remote service is not an RDP server. Check the address and port.',
    };
  }
  if (has('unsupported RDP security') || has('TLS handshake failed')) {
    return {
      kind: 'error',
      heading: 'Unsupported security',
      message: 'This RDP server only offers security methods that are not supported.',
    };
  }
  if (has('server closed the connection')) {
    return { kind: 'error', message: 'The remote server closed the connection before completing setup.' };
  }
  return null;
}

export function createRdpSession({ nodi, store, conn, deviceName, target, callbacks }) {
  const openAbort = new AbortController();
  const canvas = document.createElement('canvas');
  canvas.tabIndex = 0;

  let iron = null;
  let session = null;
  let channel = null;
  let ended = false;
  let lastText = '';
  let lastLocks = '';
  let resolution = resolutionOf(conn);
  let resizeTimer = 0;
  const resizeObserver = new ResizeObserver(() => {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => requestSize(), RESIZE_DELAY);
  });
  const heldButtons = new Set();

  // Resolution

  /** The desktop size to ask for. In a hidden window, the size to fit is unknown. */
  function wantedSize() {
    if (resolution !== 'fit') return { ...parseSize(resolution), scale: 100 };
    if (!target.clientWidth || !target.clientHeight) return null;
    // The protocol takes 200 to 8192 pixels, and only even widths.
    const pixels = length => Math.max(200, Math.min(8192, Math.floor(length * devicePixelRatio)));
    return {
      width: pixels(target.clientWidth) & ~1,
      height: pixels(target.clientHeight),
      scale: Math.max(100, Math.min(500, Math.round(devicePixelRatio * 100))),
    };
  }

  function requestSize(tries = RESIZE_TRIES) {
    clearTimeout(resizeTimer);
    const size = wantedSize();
    const { width, height } = canvas;
    if (!session || !size || (size.width === width && size.height === height)) return;
    session.resize(size.width, size.height, size.scale);
    if (tries <= 1) return;
    resizeTimer = setTimeout(() => {
      // The server may have chosen a size close to the one asked for.
      if (canvas.width === width && canvas.height === height) requestSize(tries - 1);
    }, RESIZE_RETRY);
  }

  // Input

  function sendInput(...events) {
    if (!session) return;
    const transaction = new iron.Backend.InputTransaction();
    for (const event of events) transaction.addEvent(event);
    session.applyInputs(transaction);
  }

  function syncLocks(event) {
    if (!session) return;
    // Macs have no Num Lock: their number pad always types digits.
    const locks = [
      event.getModifierState('ScrollLock'),
      IS_MAC || event.getModifierState('NumLock'),
      event.getModifierState('CapsLock'),
    ];
    const key = locks.join();
    if (key === lastLocks) return;
    lastLocks = key;
    session.synchronizeLockKeys(...locks, false);
  }

  function onKeyDown(event) {
    event.preventDefault();
    syncLocks(event);
    const code = scancode(event.code);
    if (code === undefined) return;
    if (event.repeat && /^(Control|Shift|Alt|Meta)/.test(event.code)) return;
    sendInput(iron.Backend.DeviceEvent.keyPressed(code));
  }

  function onKeyUp(event) {
    event.preventDefault();
    syncLocks(event);
    const code = scancode(event.code);
    if (code === undefined) return;
    sendInput(iron.Backend.DeviceEvent.keyReleased(code));
    // Macs do not report the release of keys that were held together with Command.
    if (IS_MAC && event.code.startsWith('Meta')) session?.releaseAllInputs();
  }

  function onBlur() {
    heldButtons.clear();
    session?.releaseAllInputs();
  }

  function moveEvent(event) {
    // The picture keeps its proportions and is centered in the canvas element.
    const box = canvas.getBoundingClientRect();
    const scale = Math.min(box.width / canvas.width, box.height / canvas.height);
    const position = (client, start, size, pixels) => {
      const value = Math.floor((client - start - (size - pixels * scale) / 2) / scale);
      return Math.max(0, Math.min(pixels - 1, value));
    };
    return iron.Backend.DeviceEvent.mouseMove(
      position(event.clientX, box.left, box.width, canvas.width),
      position(event.clientY, box.top, box.height, canvas.height),
    );
  }

  function onMouseMove(event) {
    if (!session || (event.target !== canvas && heldButtons.size === 0)) return;
    sendInput(moveEvent(event));
  }

  function onPointerDown(event) {
    // Keeps mouse events coming while a drag leaves the window.
    canvas.setPointerCapture(event.pointerId);
  }

  function onMouseDown(event) {
    event.preventDefault();
    if (!session) return;
    focusIfSelected();
    syncLocks(event);
    heldButtons.add(event.button);
    sendInput(moveEvent(event), iron.Backend.DeviceEvent.mouseButtonPressed(event.button));
  }

  function onMouseUp(event) {
    if (!session || !heldButtons.delete(event.button)) return;
    event.preventDefault();
    sendInput(moveEvent(event), iron.Backend.DeviceEvent.mouseButtonReleased(event.button));
  }

  function onWheel(event) {
    event.preventDefault();
    if (!session) return;
    // 120 is one step of a wheel. An event can carry at most 255.
    const unit = event.deltaMode === WheelEvent.DOM_DELTA_PIXEL ? 1
      : event.deltaMode === WheelEvent.DOM_DELTA_LINE ? 40 : 255;
    const amount = delta => Math.round(Math.max(-255, Math.min(255, delta * unit)));
    const vertical = amount(-event.deltaY);
    const horizontal = amount(event.deltaX);
    const events = [moveEvent(event)];
    if (vertical) events.push(iron.Backend.DeviceEvent.wheelRotations(true, vertical, 0));
    if (horizontal) events.push(iron.Backend.DeviceEvent.wheelRotations(false, horizontal, 0));
    sendInput(...events);
  }

  function onContextMenu(event) {
    event.preventDefault();
  }

  function focusIfSelected() {
    if (nodi.window.selected && session) canvas.focus({ preventScroll: true });
  }

  function attachInput() {
    canvas.addEventListener('keydown', onKeyDown);
    canvas.addEventListener('keyup', onKeyUp);
    canvas.addEventListener('blur', onBlur);
    canvas.addEventListener('pointerdown', onPointerDown);
    canvas.addEventListener('mousedown', onMouseDown);
    canvas.addEventListener('wheel', onWheel, { passive: false });
    canvas.addEventListener('contextmenu', onContextMenu);
    window.addEventListener('mousemove', onMouseMove);
    window.addEventListener('mouseup', onMouseUp);
  }

  // Clipboard

  function pasteText() {
    const data = new iron.Backend.ClipboardData();
    if (lastText) data.addText('text/plain', lastText);
    session?.onClipboardPaste(data).catch(() => {});
  }

  function onRemoteClipboard(data) {
    if (ended) return;
    const item = data.items().find(entry => entry.mimeType() === 'text/plain');
    if (item) callbacks.onClipboard?.(item.value().replaceAll('\r\n', '\n'));
  }

  function onCursor(kind, url, x, y) {
    canvas.style.cursor = kind === 'hidden' ? 'none'
      : kind === 'url' ? `url(${url}) ${Math.round(x)} ${Math.round(y)}, default`
        : 'default';
  }

  // Lifecycle

  function cleanup() {
    openAbort.abort();
    resizeObserver.disconnect();
    clearTimeout(resizeTimer);
    window.removeEventListener('mousemove', onMouseMove);
    window.removeEventListener('mouseup', onMouseUp);
    const current = session;
    session = null;
    try {
      current?.shutdown();
    } catch {
      // The session has already ended.
    }
    channel?.close();
    canvas.remove();
  }

  function finish(result) {
    if (ended) return;
    ended = true;
    cleanup();
    callbacks.onDisconnected?.(result);
  }

  function classifyConnectError(err) {
    const server = classifyServerError(channel.lastError);
    if (server) return server;
    const kind = typeof err?.kind === 'function' ? err.kind() : null;
    if (kind === WRONG_PASSWORD || kind === LOGON_FAILURE) {
      return { kind: 'auth', message: 'Authentication failed. Check your username and password and try again.' };
    }
    if (kind === ACCESS_DENIED) {
      return { kind: 'auth', message: 'This account is not allowed to sign in remotely.' };
    }
    if (kind === NEGOTIATION_FAILURE) {
      return {
        kind: 'error',
        heading: 'Unsupported security',
        message: 'This RDP server only offers security methods that are not supported.',
      };
    }
    return classifyChannelEnd(channel, false, deviceName)
      ?? { kind: 'error', message: `Could not connect to ${conn.host}:${conn.port}.` };
  }

  /** Returns whether to go on with this server. Otherwise the session has ended. */
  async function verifyServer({ keyType, fingerprint }) {
    let saved;
    try {
      saved = await store.getTrustedIdentity(conn);
    } catch {
      finish({
        kind: 'error',
        heading: 'Verification failed',
        message: 'Could not read the saved server identity. Connection aborted for safety.',
      });
      return false;
    }
    if (ended) return false;
    if (saved?.fingerprint === fingerprint) return true;

    const approved = await callbacks.onVerifyServer({
      status: saved ? 'changed' : 'new',
      keyType,
      fingerprint,
      previousFingerprint: saved?.fingerprint || '',
    });
    if (ended) return false;
    if (!approved) {
      finish({ kind: 'refused', message: 'Connection canceled because the server identity was not approved.' });
      return false;
    }
    try {
      await store.saveTrustedIdentity(conn, keyType, fingerprint);
    } catch {
      // Proceed even if shared data sync is momentarily slow.
    }
    return !ended;
  }

  function connectIron(credentials, credssp) {
    const { Backend } = iron;
    const size = wantedSize() ?? { width: 1920, height: 1080, scale: 100 };
    return new Backend.SessionBuilder()
      .destination(conn.host.includes(':') ? `[${conn.host}]:${conn.port}` : `${conn.host}:${conn.port}`)
      .proxyAddress('wss://nodi.invalid')
      .authToken('nodi')
      .desktopSize(new Backend.DesktopSize(size.width, size.height))
      .renderCanvas(canvas)
      .setCursorStyleCallbackContext(null)
      .setCursorStyleCallback(onCursor)
      .remoteClipboardChangedCallback(onRemoteClipboard)
      .forceClipboardUpdateCallback(pasteText)
      .extension(iron.clientName('Nodi'))
      .extension(iron.colorDepth(32))
      .extension(iron.desktopScaleFactor(size.scale))
      .extension(iron.displayControl(true))
      // Servers that chose plain TLS sign in automatically only without CredSSP.
      .extension(iron.enableCredssp(credssp))
      .extension(iron.credentialsCallback(() => credentials))
      .connect();
  }

  async function run() {
    iron = await loadIron();
    if (ended) return;

    const input = { host: conn.host, port: conn.port };
    const call = { device: conn.device, capability: CAPABILITY, version: 1, signal: openAbort.signal };
    const server = await nodi.devices.call({ ...call, operation: 'rdp-probe', input, timeout: PROBE_TIMEOUT });
    if (ended || !(await verifyServer(server))) return;

    const entered = await callbacks.onCredentialsRequired(['username', 'password']);
    if (ended) return;
    if (!entered) {
      finish({ kind: 'canceled', message: 'Authentication canceled.' });
      return;
    }

    const opened = await nodi.devices.open({
      ...call,
      operation: 'rdp-connect',
      input: { ...input, fingerprint: server.fingerprint },
    });
    if (ended) {
      opened.close();
      return;
    }
    channel = new NodiChannel(opened);
    const socket = new ChannelSocket(channel);

    let connected;
    try {
      const credentials = { ...splitUsername(entered.username), password: entered.password };
      connected = await connectOver(socket, channel, () => connectIron(credentials, server.security === 'credssp'));
    } catch (err) {
      if (!ended) finish(classifyConnectError(err));
      return;
    }
    if (ended) return;

    session = connected;
    attachInput();
    target.append(canvas);
    resizeObserver.observe(target);
    const running = session.run();
    callbacks.onConnected?.();
    focusIfSelected();
    try {
      await running;
      finish({ kind: 'lost', message: 'The remote server closed the connection.' });
    } catch {
      finish(classifyChannelEnd(channel, true, deviceName) ?? { kind: 'lost', message: 'Connection lost.' });
    }
  }

  return {
    async start() {
      try {
        await run();
      } catch (err) {
        finish(classifyServerError(err)
          ?? { kind: 'error', message: classifyOpenError(err, conn, deviceName, 'RDP') });
      }
    },
    isConnected() {
      return session !== null;
    },
    focus() {
      focusIfSelected();
    },
    sendCtrlAltDel() {
      if (!session) return;
      const { keyPressed, keyReleased } = iron.Backend.DeviceEvent;
      const keys = ['ControlLeft', 'AltLeft', 'Delete'].map(scancode);
      sendInput(...keys.map(key => keyPressed(key)), ...keys.map(key => keyReleased(key)));
      focusIfSelected();
    },
    setResolution(value) {
      resolution = value;
      requestSize();
      focusIfSelected();
    },
    sendClipboard(text) {
      if (!session || typeof text !== 'string') return;
      lastText = text.replace(/\r?\n/g, '\r\n');
      pasteText();
    },
    disconnect() {
      finish({ kind: 'disconnected' });
    },
    destroy() {
      if (ended) return;
      ended = true;
      cleanup();
    },
  };
}
