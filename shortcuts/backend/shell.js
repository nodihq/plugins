import nodi from 'nodi';

// PowerShell expects the UTF-16LE code units of the script, without a BOM.
function encodedCommand(script) {
  const bytes = new Uint8Array(script.length * 2);
  const view = new DataView(bytes.buffer);
  for (let i = 0; i < script.length; i++) view.setUint16(i * 2, script.charCodeAt(i), true);
  return bytes.toBase64();
}

function commandFor(windows, script) {
  if (!windows) return ['sh', '-c', script];
  // Configure both the console and native pipelines before invoking the user script.
  const body = encodedCommand(script + '\nif(!$?){if($LASTEXITCODE){exit $LASTEXITCODE}exit 1}');
  return ['powershell.exe', '-NoProfile', '-NonInteractive', '-Command',
    '$OutputEncoding=New-Object Text.UTF8Encoding $false;' +
    'try{[Console]::OutputEncoding=$OutputEncoding}catch{};' +
    "& ([ScriptBlock]::Create([Text.Encoding]::Unicode.GetString([Convert]::FromBase64String('" + body + "'))))"];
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

async function readOutput(connection, append) {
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

export async function command(step, job, call) {
  const device = step.device;
  // Device summaries have no OS field. Windows exposes drive roots instead of /.
  const { roots } = await nodi.devices.call({
    device, capability: 'system.files', version: 1, operation: 'roots', input: {},
  }, call);
  job.check();
  const input = { command: commandFor(!roots.includes('/'), step.command) };
  const connection = await nodi.devices.open({
    device, capability: 'system.shell', version: 1, operation: 'exec', input,
  }, call);
  job.cancel = () => connection.close();
  try {
    job.check();
    await connection.end();
    const code = await readOutput(connection, job.append);
    if (code !== 0) throw new Error('Command exited with code ' + code + '.');
  } finally {
    connection.close();
    job.cancel = null;
  }
}
