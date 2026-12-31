import { ErrorCode } from '/sdk/nodi.js';

// Base64 of the UTF-16LE code units, so no quote or line break needs escaping.
function encode(script) {
  const bytes = new Uint8Array(script.length * 2);
  const view = new DataView(bytes.buffer);
  for (let i = 0; i < script.length; i++) view.setUint16(i * 2, script.charCodeAt(i), true);
  let binary = '';
  for (let i = 0; i < bytes.length; i += 8192) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
  }
  return btoa(binary);
}

export function commandFor(os, script) {
  if (os === 'linux' || os === 'darwin') return ['sh', '-c', script];
  if (os === 'windows') {
    // -EncodedCommand writes errors to a pipe as XML, so decode the script here.
    // Windows PowerShell writes in the system code page unless told otherwise.
    const body = encode(script + '\nif(!$?){if($LASTEXITCODE){exit $LASTEXITCODE}exit 1}');
    return ['powershell.exe', '-NoProfile', '-NonInteractive', '-Command',
      'try{[Console]::OutputEncoding=New-Object Text.UTF8Encoding $false}catch{};' +
      "& ([ScriptBlock]::Create([Text.Encoding]::Unicode.GetString([Convert]::FromBase64String('" + body + "'))))"];
  }
  throw new Error('Unsupported system');
}

// A stream read may split a header, a payload, a character or a terminal escape.
// Keep decoder and escape state separate for each of the two pipes.
function plainText() {
  const decoder = new TextDecoder();
  let state = 'text';
  return bytes => {
    const text = decoder.decode(bytes, { stream: bytes !== undefined });
    let start = 0;
    let result = '';
    for (let i = 0; i < text.length; i++) {
      const ch = text[i];
      if (state === 'text') {
        if (ch >= ' ' && (ch < '\x7f' || ch > '\x9f')) continue;
        if (ch === '\t' || ch === '\n' || ch === '\r') continue;
        result += text.slice(start, i);
        if (ch === '\x1b') state = 'escape';
        if (ch === '\x9b') state = 'csi';
        if (ch === '\x9d' || ch === '\x90') state = 'string';
      } else if (state === 'escape') {
        if (ch === '[') state = 'csi';
        else if (']P^_X'.includes(ch)) state = 'string';
        else if (ch >= '0') state = 'text';
      } else if (state === 'csi') {
        if (ch >= '@' && ch <= '~') state = 'text';
      } else if (ch === '\x07' || ch === '\x9c' || (state === 'terminator' && ch === '\\')) {
        state = 'text';
      } else {
        state = ch === '\x1b' ? 'terminator' : 'string';
      }
      start = i + 1;
    }
    return result + text.slice(start);
  };
}

export async function readOutput(connection, append) {
  const stdout = plainText();
  const stderr = plainText();
  let chunk = new Uint8Array();
  const invalid = () => new Error('Invalid shell response');

  async function take(length) {
    const buffer = new Uint8Array(length);
    let offset = 0;
    while (offset < length) {
      if (!chunk.length) chunk = await connection.read();
      if (!chunk) throw invalid();
      const count = Math.min(length - offset, chunk.length);
      buffer.set(chunk.subarray(0, count), offset);
      chunk = chunk.subarray(count);
      offset += count;
    }
    return buffer;
  }

  try {
    for (;;) {
      const header = await take(5);
      const kind = header[0];
      const length = new DataView(header.buffer).getUint32(1);
      if (kind === 5) {
        if (length !== 4) throw invalid();
        const exit = await take(4);
        if (chunk.length || await connection.read() !== null) throw invalid();
        return new DataView(exit.buffer).getUint32(0);
      }
      if ((kind !== 3 && kind !== 4) || !length || length > 16384) throw invalid();
      const decode = kind === 3 ? stdout : stderr;
      append(decode(await take(length)), kind === 4);
    }
  } finally {
    append(stdout(), false);
    append(stderr(), true);
  }
}

export function failure(error, started) {
  switch (error.code) {
    case ErrorCode.DENIED: return 'Permission denied.';
    case ErrorCode.LOGIN_REQUIRED: return 'Admin login required.';
    case ErrorCode.CANCELED: return started ? 'The command was canceled.' : 'The request was canceled.';
    case ErrorCode.SYSTEM_ACCESS_OFF: return 'System access is off on this device.';
    case ErrorCode.UNAVAILABLE: return started ? 'Lost the connection to the device.' : 'The device is unreachable.';
    case ErrorCode.TIMEOUT: return 'The device did not respond in time.';
    case ErrorCode.BUSY: return 'The device is busy.';
    case ErrorCode.NOT_FOUND: return 'The shell or command service is missing.';
    case ErrorCode.TOO_LARGE: return 'The command is too long.';
    case ErrorCode.BAD_REQUEST: case ErrorCode.INVALID_INPUT: return 'The device cannot accept this command.';
    default: return started ? 'The output stream ended unexpectedly.' : 'The shell could not start.';
  }
}
