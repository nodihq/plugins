// Passive RFB 3.x handshake observer.
// Inspects bytes during the initial handshake without altering them to distinguish:
// 1. Non-VNC servers (invalid RFB ProtocolVersion banner).
// 2. Unsupported security types (RFB 3.3/3.7/3.8, VeNCrypt subtypes, Tight auth subtypes).
// 3. Sign-in methods requiring window.crypto.subtle (ARD, RA2ne) in a non-secure context.

const SEC_NONE = 1;
const SEC_VNCAUTH = 2;
const SEC_RA2NE = 6;
const SEC_TIGHT = 16;
const SEC_VENCRYPT = 19;
const SEC_XVP = 22;
const SEC_ARD = 30;
const SEC_MSLOGON2 = 113;
const SEC_PLAIN = 256;

const SUPPORTED_SECURITY_TYPES = new Set([
  SEC_NONE,
  SEC_VNCAUTH,
  SEC_RA2NE,
  SEC_TIGHT,
  SEC_VENCRYPT,
  SEC_XVP,
  SEC_ARD,
  SEC_MSLOGON2,
  SEC_PLAIN,
]);

const SUBTLE_REQUIRED_TYPES = new Set([SEC_ARD, SEC_RA2NE]);

const SUPPORTED_RFB_VERSIONS = new Set([
  '003.003',
  '003.006',
  '003.007',
  '003.008',
  '003.889',
  '004.000',
  '004.001',
  '005.000',
]);

const SUPPORTED_TIGHT_AUTH = new Set(['STDVNOAUTH__', 'STDVVNCAUTH_', 'TGHTULGNAUTH']);

function concatBytes(a, b) {
  if (a.length === 0) return b.slice();
  const out = new Uint8Array(a.length + b.length);
  out.set(a, 0);
  out.set(b, a.length);
  return out;
}

function readAscii(bytes, start, len) {
  let out = '';
  for (let i = 0; i < len; i++) {
    out += String.fromCharCode(bytes[start + i]);
  }
  return out;
}

function readU32BE(bytes, off) {
  return ((bytes[off] << 24) | (bytes[off + 1] << 16) | (bytes[off + 2] << 8) | bytes[off + 3]) >>> 0;
}

/**
 * @param {{ hasCryptoSubtle: boolean, onAbort: (reason: 'needs-secure-context') => void }} options
 */
export function createRfbHandshakeObserver({ hasCryptoSubtle, onAbort }) {
  let stopped = false;
  let stage = 'version';
  let rfbVersion = 3.8;
  let inBuf = new Uint8Array(0);
  let issue = null;

  function fail(reason, abortNow = false) {
    if (issue) return;
    issue = reason;
    stopped = true;
    if (abortNow) {
      onAbort(reason);
    }
  }

  function selectSecurity(type) {
    if (SUBTLE_REQUIRED_TYPES.has(type) && !hasCryptoSubtle) {
      fail('needs-secure-context', true);
      return;
    }
    if (type === SEC_VENCRYPT) {
      stage = 'vencrypt-version';
      return;
    }
    if (type === SEC_TIGHT) {
      stage = 'tight-tunnels';
      return;
    }
    // Handshake security selection succeeded; stop sniffing.
    stopped = true;
  }

  function parseIncoming() {
    while (!stopped) {
      if (stage === 'version') {
        if (inBuf.length < 12) return;
        const banner = readAscii(inBuf, 0, 12);
        inBuf = inBuf.subarray(12);
        if (!banner.startsWith('RFB ') || !banner.endsWith('\n')) {
          fail('not-vnc');
          return;
        }
        const ver = banner.slice(4, 11);
        if (!SUPPORTED_RFB_VERSIONS.has(ver)) {
          // Repeater ID "000.000" is valid RFB repeater syntax; anything else is not VNC / unsupported.
          if (ver === '000.000') {
            stopped = true;
            return;
          }
          fail('not-vnc');
          return;
        }
        rfbVersion = ver === '003.003' || ver === '003.006' ? 3.3 : (ver === '003.007' ? 3.7 : 3.8);
        stage = rfbVersion >= 3.7 ? 'security-list' : 'security-33';
      } else if (stage === 'security-list') {
        if (inBuf.length < 1) return;
        const count = inBuf[0];
        if (count === 0) {
          // Server will send a SecurityReason string (handled via securityfailure event).
          stopped = true;
          return;
        }
        if (inBuf.length < 1 + count) return;
        const types = inBuf.subarray(1, 1 + count);
        inBuf = inBuf.subarray(1 + count);
        let chosen = -1;
        for (const t of types) {
          if (SUPPORTED_SECURITY_TYPES.has(t)) {
            chosen = t;
            break;
          }
        }
        if (chosen === -1) {
          fail('unsupported-security');
          return;
        }
        selectSecurity(chosen);
      } else if (stage === 'security-33') {
        if (inBuf.length < 4) return;
        const scheme = readU32BE(inBuf, 0);
        inBuf = inBuf.subarray(4);
        if (scheme === 0) {
          stopped = true;
          return;
        }
        if (!SUPPORTED_SECURITY_TYPES.has(scheme)) {
          fail('unsupported-security');
          return;
        }
        selectSecurity(scheme);
      } else if (stage === 'vencrypt-version') {
        if (inBuf.length < 2) return;
        const major = inBuf[0];
        const minor = inBuf[1];
        inBuf = inBuf.subarray(2);
        if (major !== 0 || minor !== 2) {
          fail('unsupported-security');
          return;
        }
        stage = 'vencrypt-ack';
      } else if (stage === 'vencrypt-ack') {
        if (inBuf.length < 1) return;
        const ack = inBuf[0];
        inBuf = inBuf.subarray(1);
        if (ack !== 0) {
          fail('unsupported-security');
          return;
        }
        stage = 'vencrypt-subtypes';
      } else if (stage === 'vencrypt-subtypes') {
        if (inBuf.length < 1) return;
        const count = inBuf[0];
        if (count < 1) {
          fail('unsupported-security');
          return;
        }
        if (inBuf.length < 1 + count * 4) return;
        let chosen = -1;
        for (let i = 0; i < count; i++) {
          const sub = readU32BE(inBuf, 1 + i * 4);
          if (sub !== SEC_VENCRYPT && SUPPORTED_SECURITY_TYPES.has(sub)) {
            chosen = sub;
            break;
          }
        }
        inBuf = inBuf.subarray(1 + count * 4);
        if (chosen === -1) {
          fail('unsupported-security');
          return;
        }
        selectSecurity(chosen);
      } else if (stage === 'tight-tunnels') {
        if (inBuf.length < 4) return;
        const tightTunnels = readU32BE(inBuf, 0);
        if (inBuf.length < 4 + tightTunnels * 16) return;
        inBuf = inBuf.subarray(4 + tightTunnels * 16);
        stage = 'tight-auth';
      } else if (stage === 'tight-auth') {
        if (inBuf.length < 4) return;
        const count = readU32BE(inBuf, 0);
        if (count === 0) {
          stopped = true;
          return;
        }
        if (inBuf.length < 4 + count * 16) return;
        let supported = false;
        for (let i = 0; i < count; i++) {
          const sig = readAscii(inBuf, 4 + i * 16 + 4, 12);
          if (SUPPORTED_TIGHT_AUTH.has(sig)) {
            supported = true;
            break;
          }
        }
        inBuf = inBuf.subarray(4 + count * 16);
        if (!supported) {
          fail('unsupported-security');
          return;
        }
        stopped = true;
      } else {
        stopped = true;
      }
    }
  }

  return {
    onIncoming(chunk) {
      if (stopped || !chunk || chunk.length === 0) return true;
      inBuf = concatBytes(inBuf, chunk);
      parseIncoming();
      return issue !== 'needs-secure-context';
    },
    stop() {
      stopped = true;
      inBuf = new Uint8Array(0);
    },
    get issue() {
      return issue;
    },
  };
}
