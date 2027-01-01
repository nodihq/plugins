// Connection storage, validation, and server identity trust store using nodi.data.
// Passwords are never stored here or serialized into nodi.data.

export const PROTOCOLS = Object.freeze([
  Object.freeze({ id: 'vnc', label: 'VNC', defaultPort: 5900 }),
  Object.freeze({ id: 'rdp', label: 'RDP', defaultPort: 3389 }),
]);

/** What the resolution menu offers besides the choices 'original' and 'fit'. */
export const SIZES = Object.freeze([
  '2560x1600', '2048x1536', '1920x1200', '1920x1080', '1680x1050', '1600x1200',
  '1600x1000', '1280x1024', '1280x800', '1280x720', '1024x768', '800x600',
]);

const CONN_PREFIX = 'conn.';
const TRUST_PREFIX = 'trust.';
const ID_PATTERN = /^[A-Za-z0-9._-]{1,64}$/;
const MAX_NAME = 160;
const MAX_HOST = 255;
const MAX_USER = 255;

// Pure-JS SHA-256 (FIPS 180-4) so fingerprints work in non-secure contexts
// (such as opening the panel over HTTP via a LAN IP) where window.crypto.subtle is unavailable.
const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

/** @param {Uint8Array} bytes @returns {Uint8Array} */
export function sha256(bytes) {
  const len = bytes.length;
  const bitLenHi = Math.floor(len / 0x20000000);
  const bitLenLo = (len << 3) >>> 0;
  const paddedLen = ((len + 9 + 63) >> 6) << 6;
  const padded = new Uint8Array(paddedLen);
  padded.set(bytes);
  padded[len] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(paddedLen - 8, bitLenHi, false);
  view.setUint32(paddedLen - 4, bitLenLo, false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;
  const w = new Uint32Array(64);

  for (let off = 0; off < paddedLen; off += 64) {
    for (let i = 0; i < 16; i++) {
      w[i] = view.getUint32(off + i * 4, false);
    }
    for (let i = 16; i < 64; i++) {
      const s0 = ((w[i - 15] >>> 7) | (w[i - 15] << 25)) ^
        ((w[i - 15] >>> 18) | (w[i - 15] << 14)) ^ (w[i - 15] >>> 3);
      const s1 = ((w[i - 2] >>> 17) | (w[i - 2] << 15)) ^
        ((w[i - 2] >>> 19) | (w[i - 2] << 13)) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }

    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;

    for (let i = 0; i < 64; i++) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + SHA256_K[i] + w[i]) >>> 0;
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;

      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }

  const out = new Uint8Array(32);
  const outView = new DataView(out.buffer);
  outView.setUint32(0, h0, false);
  outView.setUint32(4, h1, false);
  outView.setUint32(8, h2, false);
  outView.setUint32(12, h3, false);
  outView.setUint32(16, h4, false);
  outView.setUint32(20, h5, false);
  outView.setUint32(24, h6, false);
  outView.setUint32(28, h7, false);
  return out;
}

/** @param {Uint8Array} bytes @returns {string} */
export function sha256Hex(bytes) {
  const digest = sha256(bytes);
  let hex = '';
  for (let i = 0; i < digest.length; i++) {
    hex += digest[i].toString(16).padStart(2, '0');
  }
  return hex;
}

/** @param {Uint8Array} publicKey @returns {string} */
export function formatFingerprint(publicKey) {
  const digest = sha256(publicKey);
  const pairs = [];
  for (let i = 0; i < digest.length; i++) {
    pairs.push(digest[i].toString(16).padStart(2, '0'));
  }
  return 'SHA256:' + pairs.join(':');
}

export function defaultPortFor(protocol) {
  return PROTOCOLS.find(p => p.id === protocol)?.defaultPort ?? 5900;
}

export function protocolLabel(protocol) {
  const found = PROTOCOLS.find(p => p.id === protocol);
  if (found) return found.label;
  if (typeof protocol === 'string' && protocol) return protocol.toUpperCase();
  return 'VNC';
}

export function isSupportedProtocol(protocol) {
  return PROTOCOLS.some(p => p.id === protocol);
}

/** RDP servers make a desktop for each session, so only VNC servers have an original size. */
export function resolutionOf(conn) {
  if (conn.protocol === 'rdp') return SIZES.includes(conn.resolution) ? conn.resolution : 'fit';
  return conn.resolution || 'original';
}

export function parseSize(size) {
  const [width, height] = size.split('x').map(Number);
  return { width, height };
}

export function makeId() {
  const bytes = new Uint8Array(8);
  crypto.getRandomValues(bytes);
  let hex = '';
  for (const b of bytes) hex += b.toString(16).padStart(2, '0');
  return 'c-' + hex;
}

export function hasControlOrSpace(str) {
  for (let i = 0; i < str.length; i++) {
    const code = str.charCodeAt(i);
    if (code <= 0x20 || code === 0x7f) return true;
  }
  return false;
}

/**
 * Validates and normalizes a connection object from untrusted shared data or user form input.
 * Explicitly drops any unknown fields (including password).
 */
export function normalizeConnection(raw, fallbackId = '') {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const id = typeof raw.id === 'string' && ID_PATTERN.test(raw.id)
    ? raw.id
    : (ID_PATTERN.test(fallbackId) ? fallbackId : '');
  if (!id) return null;

  const name = typeof raw.name === 'string' ? raw.name.trim() : '';
  if (!name || name.length > MAX_NAME) return null;

  const protocol = typeof raw.protocol === 'string' ? raw.protocol.trim().toLowerCase() : 'vnc';
  if (!protocol || !/^[a-z0-9-]{1,16}$/.test(protocol)) return null;

  const device = typeof raw.device === 'string' ? raw.device.trim() : '';
  if (!device || device.length > 128) return null;

  const host = typeof raw.host === 'string' ? raw.host.trim() : '';
  if (!host || host.length > MAX_HOST || hasControlOrSpace(host)) return null;

  const port = Number(raw.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;

  const username = typeof raw.username === 'string' ? raw.username.trim().slice(0, MAX_USER) : '';

  const resolution = raw.resolution === 'fit' || SIZES.includes(raw.resolution) ? raw.resolution : '';

  return { id, name, protocol, device, host, port, username, resolution };
}

export function connectionKey(id) {
  return CONN_PREFIX + id;
}

export function isConnectionKey(key) {
  return typeof key === 'string' && key.startsWith(CONN_PREFIX);
}

export function trustKey(conn) {
  const input = `${conn.protocol}\0${conn.device}\0${conn.host.toLowerCase()}\0${conn.port}`;
  const bytes = new TextEncoder().encode(input);
  return TRUST_PREFIX + sha256Hex(bytes).slice(0, 32);
}

export function normalizeTrust(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  if (typeof raw.fingerprint !== 'string' || !raw.fingerprint.startsWith('SHA256:')) return null;
  const keyType = typeof raw.keyType === 'string' && raw.keyType ? raw.keyType.slice(0, 32) : 'RSA';
  return { keyType, fingerprint: raw.fingerprint };
}

export function createStore(dataApi) {
  return {
    async listConnections() {
      const keys = await dataApi.list();
      const connKeys = keys.filter(isConnectionKey);
      const values = await Promise.all(connKeys.map(k => dataApi.get(k)));
      const items = [];
      for (let i = 0; i < connKeys.length; i++) {
        const id = connKeys[i].slice(CONN_PREFIX.length);
        const item = normalizeConnection(values[i], id);
        if (item) items.push(item);
      }
      items.sort((a, b) => a.name.localeCompare(b.name) || a.host.localeCompare(b.host));
      return items;
    },

    async saveConnection(conn) {
      const clean = normalizeConnection(conn);
      if (!clean) throw new Error('Invalid connection settings.');
      await dataApi.set(connectionKey(clean.id), clean);
      return clean;
    },

    async deleteConnection(id) {
      if (!ID_PATTERN.test(id)) return;
      await dataApi.remove(connectionKey(id));
    },

    async getTrustedIdentity(conn) {
      const raw = await dataApi.get(trustKey(conn));
      if (raw === null || raw === undefined) return null;
      const trust = normalizeTrust(raw);
      if (!trust) {
        throw new Error('Saved server identity record is invalid.');
      }
      return trust;
    },

    async saveTrustedIdentity(conn, keyType, fingerprint) {
      await dataApi.set(trustKey(conn), {
        protocol: conn.protocol,
        device: conn.device,
        host: conn.host,
        port: conn.port,
        keyType: String(keyType || 'RSA').slice(0, 32),
        fingerprint,
      });
    },
  };
}
