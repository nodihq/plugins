// VNC session controller wrapping noVNC RFB and NodiChannel.

import { NodiChannel } from './channel.js';
import { classifyChannelEnd, classifyOpenError } from './errors.js';
import { createRfbHandshakeObserver } from './rfb-sniff.js';
import { formatFingerprint, parseSize, resolutionOf } from './store.js';

const RESIZE_DELAY = 300;

let rfbModulePromise = null;

function loadRFB() {
  rfbModulePromise ??= import('./vendor/rfb.js').then(m => m.default);
  return rfbModulePromise;
}

function classifyDisconnect({
  userInitiated,
  authCanceled,
  verifyRejected,
  trustReadFailed,
  handshakeIssue,
  securityFailure,
  requestedTypes,
  channel,
  connected,
  deviceName,
}) {
  if (userInitiated) {
    return { kind: 'disconnected' };
  }
  if (handshakeIssue === 'needs-secure-context') {
    return {
      kind: 'error',
      heading: 'Can’t sign in from this address',
      message: 'This server’s sign-in method only works when you open Nodi at localhost on the computer running it.',
    };
  }
  if (trustReadFailed) {
    return {
      kind: 'error',
      heading: 'Verification failed',
      message: 'Could not read the saved server identity. Connection aborted for safety.',
    };
  }
  if (verifyRejected) {
    return { kind: 'refused', message: 'Connection canceled because the server identity was not approved.' };
  }
  if (authCanceled) {
    return { kind: 'canceled', message: 'Authentication canceled.' };
  }
  if (securityFailure) {
    const wantsUser = Array.isArray(requestedTypes) && requestedTypes.includes('username');
    const reason = typeof securityFailure.reason === 'string' ? securityFailure.reason.trim() : '';
    if (/too many|blacklisted/i.test(reason)) {
      return { kind: 'auth', message: 'Too many authentication failures. Wait a moment and try again.' };
    }
    if (/unsupported|no supported|security/i.test(reason) && !/auth|pass|cred|fail/i.test(reason)) {
      return { kind: 'auth', message: `Security negotiation failed: ${reason}` };
    }
    return {
      kind: 'auth',
      message: wantsUser
        ? 'Authentication failed. Check your username and password and try again.'
        : 'Authentication failed. Check your password and try again.',
    };
  }
  if (handshakeIssue === 'not-vnc') {
    return {
      kind: 'error',
      heading: 'Not a VNC server',
      message: 'The remote service is not a VNC server. Check the address and port.',
    };
  }
  if (handshakeIssue === 'unsupported-security') {
    return {
      kind: 'error',
      heading: 'Unsupported security',
      message: 'This VNC server only offers security methods that are not supported.',
    };
  }
  const ended = classifyChannelEnd(channel, connected, deviceName);
  if (ended) return ended;
  if (!connected) {
    return {
      kind: 'error',
      heading: 'Unsupported server',
      message: 'The remote service is not a VNC server or uses an unsupported security method.',
    };
  }
  return { kind: 'lost', message: 'Connection lost.' };
}

export function createVncSession({ nodi, store, conn, deviceName, target, callbacks }) {
  let rfb = null;
  let channel = null;
  let stream = null;
  let observer = null;
  let destroyed = false;
  let connected = false;
  let userInitiated = false;
  let authCanceled = false;
  let verifyRejected = false;
  let trustReadFailed = false;
  let credentialsPending = false;
  let securityFailure = null;
  let requestedTypes = [];
  let resizable = false;
  let originalSize = null;
  let resolution = resolutionOf(conn);
  let resizeTimer = 0;
  const resizeObserver = new ResizeObserver(() => {
    clearTimeout(resizeTimer);
    if (resolution === 'fit') resizeTimer = setTimeout(requestSize, RESIZE_DELAY);
  });
  const openAbort = new AbortController();

  /**
   * Some servers announce that their size can be changed and then refuse every change. Asking for
   * the size that they already have tells them apart. Requests describe one screen, so servers with
   * more keep what they have.
   */
  function findResizable(client) {
    const handle = client._handleExtendedDesktopSize;
    let asked = false;
    client._handleExtendedDesktopSize = () => {
      if (client._sock.rQwait('ExtendedDesktopSize', 4)) return false;
      const screens = client._sock.rQpeek8();
      const { x: reason, y: status } = client._FBU;
      if (!handle.call(client)) return false;
      if (!asked && screens === 1) {
        asked = true;
        sendSize(desktopSize());
      } else if (reason === 1 && status === 0 && !resizable) {
        resizable = true;
        requestSize();
        callbacks.onResizable?.();
      }
      return true;
    };
  }

  // noVNC can only ask for the size of its element, and repeats that if the server rounds it.
  function sendSize({ width, height }) {
    rfb.constructor.messages.setDesktopSize(rfb._sock, width, height, rfb._screenID, rfb._screenFlags);
  }

  function desktopSize() {
    return { width: rfb._fbWidth, height: rfb._fbHeight };
  }

  function wantedSize() {
    if (resolution === 'original') return originalSize;
    if (resolution !== 'fit') return parseSize(resolution);
    const { width, height } = target.getBoundingClientRect();
    return { width: Math.floor(width), height: Math.floor(height) };
  }

  function requestSize() {
    clearTimeout(resizeTimer);
    if (!connected || !resizable) return;
    const wanted = wantedSize();
    const now = desktopSize();
    if (!wanted.width || !wanted.height || (wanted.width === now.width && wanted.height === now.height)) return;
    sendSize(wanted);
  }

  const focusIfSelected = () => {
    if (nodi.window.selected && rfb && connected) {
      rfb.focus({ preventScroll: true });
    }
  };

  const onPointerDown = () => {
    focusIfSelected();
  };

  function cleanup() {
    target.removeEventListener('mousedown', onPointerDown, true);
    target.removeEventListener('touchstart', onPointerDown, true);
    resizeObserver.disconnect();
    clearTimeout(resizeTimer);
    observer?.stop();
    if (rfb) {
      const current = rfb;
      rfb = null;
      try {
        current.disconnect();
      } catch {
        // Ignore errors during teardown.
      }
    }
    if (channel) {
      const current = channel;
      channel = null;
      current.close();
    }
    if (stream) {
      const current = stream;
      stream = null;
      try {
        current.close();
      } catch {
        // Ignore errors during teardown.
      }
    }
    connected = false;
  }

  async function start() {
    try {
      const RFB = await loadRFB();
      if (destroyed) return;

      const opened = await nodi.devices.open({
        device: conn.device,
        capability: 'plugin.nodihq.remote-desktop',
        version: 1,
        operation: 'connect',
        input: { host: conn.host, port: conn.port },
        signal: openAbort.signal,
      });

      if (destroyed) {
        opened.close();
        return;
      }

      stream = opened;
      observer = createRfbHandshakeObserver({
        hasCryptoSubtle: Boolean(window.crypto?.subtle),
        onAbort() {
          if (destroyed) return;
          if (rfb) {
            rfb.disconnect();
          } else {
            channel?.close();
          }
        },
      });
      channel = new NodiChannel(opened, {
        onIncoming: chunk => observer.onIncoming(chunk),
      });

      const options = { shared: true };
      if (conn.username) {
        options.credentials = { username: conn.username };
      }

      rfb = new RFB(target, channel, options);
      rfb.scaleViewport = true;
      findResizable(rfb);
      rfb.background = 'transparent';
      rfb.focusOnClick = false;

      target.addEventListener('mousedown', onPointerDown, true);
      target.addEventListener('touchstart', onPointerDown, true);

      rfb.addEventListener('connect', () => {
        if (destroyed) return;
        connected = true;
        observer?.stop();
        originalSize = desktopSize();
        resizeObserver.observe(target);
        callbacks.onConnected?.();
        focusIfSelected();
      });

      rfb.addEventListener('credentialsrequired', async event => {
        if (destroyed || !rfb || credentialsPending) return;
        credentialsPending = true;
        const types = Array.isArray(event.detail?.types) ? event.detail.types : ['password'];
        requestedTypes = types;
        let creds = null;
        try {
          creds = await callbacks.onCredentialsRequired(types);
        } finally {
          credentialsPending = false;
        }
        if (destroyed || !rfb) return;
        if (!creds) {
          authCanceled = true;
          rfb.disconnect();
          return;
        }
        rfb.sendCredentials(creds);
      });

      rfb.addEventListener('serververification', async event => {
        if (destroyed || !rfb) return;
        const detail = event.detail || {};
        const keyType = detail.type || 'RSA';
        const rawKey = detail.publickey instanceof Uint8Array
          ? detail.publickey
          : new Uint8Array(detail.publickey || []);
        const fingerprint = formatFingerprint(rawKey);

        let saved;
        try {
          saved = await store.getTrustedIdentity(conn);
        } catch {
          if (destroyed || !rfb) return;
          trustReadFailed = true;
          rfb.disconnect();
          return;
        }
        if (destroyed || !rfb) return;

        if (saved && saved.fingerprint === fingerprint) {
          rfb.approveServer();
          return;
        }

        const approved = await callbacks.onVerifyServer({
          status: saved ? 'changed' : 'new',
          keyType,
          fingerprint,
          previousFingerprint: saved?.fingerprint || '',
        });
        if (destroyed || !rfb) return;

        if (!approved) {
          verifyRejected = true;
          rfb.disconnect();
          return;
        }
        try {
          await store.saveTrustedIdentity(conn, keyType, fingerprint);
        } catch {
          // Proceed even if shared data sync is momentarily slow.
        }
        if (destroyed || !rfb) return;
        rfb.approveServer();
      });

      rfb.addEventListener('securityfailure', event => {
        securityFailure = {
          status: event.detail?.status ?? 1,
          reason: event.detail?.reason || '',
        };
      });

      rfb.addEventListener('clipboard', event => {
        if (destroyed) return;
        const text = typeof event.detail?.text === 'string' ? event.detail.text : '';
        callbacks.onClipboard?.(text);
      });

      rfb.addEventListener('disconnect', () => {
        if (destroyed) return;
        const finalChannel = channel;
        const wasConnected = connected;
        const handshakeIssue = observer?.issue || null;
        // RFB is already disconnected here; clear it before cleanup() so we
        // do not call disconnect() a second time on a disconnected instance.
        rfb = null;
        cleanup();
        const result = classifyDisconnect({
          userInitiated,
          authCanceled,
          verifyRejected,
          trustReadFailed,
          handshakeIssue,
          securityFailure,
          requestedTypes,
          channel: finalChannel,
          connected: wasConnected,
          deviceName,
        });
        callbacks.onDisconnected?.(result);
      });

      channel.start();
    } catch (err) {
      if (destroyed) return;
      cleanup();
      if (userInitiated) {
        callbacks.onDisconnected?.({ kind: 'disconnected' });
        return;
      }
      callbacks.onDisconnected?.({
        kind: 'error',
        message: classifyOpenError(err, conn, deviceName, 'VNC'),
      });
    }
  }

  return {
    start,
    isConnected() {
      return connected && !destroyed;
    },
    focus() {
      focusIfSelected();
    },
    sendCtrlAltDel() {
      if (rfb && connected) {
        rfb.sendCtrlAltDel();
        focusIfSelected();
      }
    },
    setResolution(value) {
      resolution = value;
      requestSize();
      focusIfSelected();
    },
    sendClipboard(text) {
      if (rfb && connected && typeof text === 'string') {
        rfb.clipboardPasteFrom(text);
      }
    },
    disconnect() {
      userInitiated = true;
      openAbort.abort();
      if (rfb) {
        rfb.disconnect();
      } else {
        cleanup();
        if (!destroyed) {
          callbacks.onDisconnected?.({ kind: 'disconnected' });
        }
      }
    },
    destroy() {
      if (destroyed) return;
      destroyed = true;
      userInitiated = true;
      openAbort.abort();
      cleanup();
    },
  };
}
