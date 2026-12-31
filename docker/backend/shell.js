export const accessOff = 'Turn on system access on the device running Docker.';

// system.shell v1 frames can span reads. Keep a separate UTF-8 decoder per pipe.
export async function readOutput(stream, append) {
  const decoders = { 3: new TextDecoder(), 4: new TextDecoder() };
  let rest = new Uint8Array();
  let exit;
  for (;;) {
    let bytes = await stream.read();
    if (bytes === null) break;
    if (rest.length) {
      const joined = new Uint8Array(rest.length + bytes.length);
      joined.set(rest);
      joined.set(bytes, rest.length);
      bytes = joined;
    }
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
    let pos = 0;
    while (pos + 5 <= bytes.length) {
      const type = bytes[pos];
      const size = view.getUint32(pos + 1);
      if (exit !== undefined || (type === 5 ? size !== 4 : !decoders[type] || !size || size > 16384)) {
        throw new Error('Invalid command output.');
      }
      if (pos + 5 + size > bytes.length) break;
      pos += 5;
      if (type === 5) {
        exit = view.getUint32(pos);
      } else {
        const text = decoders[type].decode(bytes.subarray(pos, pos + size), { stream: true });
        if (text) append(text, type === 4);
      }
      pos += size;
    }
    rest = bytes.slice(pos);
  }
  if (rest.length || exit === undefined) throw new Error('Incomplete command output.');
  for (const type of [3, 4]) {
    const tail = decoders[type].decode();
    if (tail) append(tail, type === 4);
  }
  return exit;
}

export function dockerError(text) {
  if (/permission denied|access is denied|requires elevated privileges|must be run with elevated/i.test(text)) {
    return 'The current user doesn’t have permission to use Docker.';
  }
  if (/cannot connect|failed to connect|daemon is not running|is the docker daemon running|connection refused|docker\.sock|docker_engine|dockerDesktopLinuxEngine/i.test(text)) {
    return 'Docker isn’t running. Start Docker on this device.';
  }
  if (/no such container|no such object|no such image/i.test(text)) {
    return 'The container or image no longer exists.';
  }
  if (/is not running|is paused/i.test(text)) return 'The container isn’t running.';
  if (/is running|running container/i.test(text)) return 'Stop the container before removing it.';
  if (/is being used|in use|conflict/i.test(text)) return 'Docker still needs this image.';
  return 'Docker couldn’t complete the request.';
}
