import nodi from 'nodi';
import { fallback, ref } from '../shared.js';

const utf8 = new TextDecoder();
const latin = new TextDecoder('latin1');
const le = new TextDecoder('utf-16le');
const be = new TextDecoder('utf-16be');
const ascii = (b, offset, n) => String.fromCharCode(...b.subarray(offset, offset + n));
const uint = (b, i = 0, n = 4, base = 256) => {
  let v = 0;
  while (n--) v = v * base + b[i++];
  return v;
};
const little = (b, i = 0) => b[i] + 256 * (b[i + 1] + 256 * (b[i + 2] + 256 * b[i + 3]));
const syncSize = (b, i) => uint(b, i, 4, 128);
const invalid = new Error('Invalid metadata');
const maxArt = 16 * 1024 * 1024;

// Read ahead for neighboring headers. Never allocate a buffer based on an unchecked tag size.
function reader(file, call) {
  let offset = -1, cache = new Uint8Array(), budget = 512 * 1024, requests = 128;
  return async (at, length) => {
    if (!Number.isSafeInteger(at) || at < 0 || !Number.isSafeInteger(length) ||
        length < 0 || length > 8192 || at + length > file.size) throw invalid;
    if (at < offset || at + length > offset + cache.length || offset < 0) {
      const n = Math.min(file.size - at, Math.max(length, Math.min(4096, Math.floor(file.size / 4))));
      if ((budget -= n) < 0 || --requests < 0) throw invalid;
      const stream = await nodi.files.read({ ...ref(file), offset: at, length: n }, call);
      try {
        cache = new Uint8Array(n);
        offset = at;
        let used = 0;
        while (used < n) {
          const chunk = await stream.read();
          if (!chunk) throw invalid;
          cache.set(chunk.subarray(0, n - used), used);
          used += chunk.length;
        }
      } finally {
        await stream.close();
      }
    }
    return cache.subarray(at - offset, at - offset + length);
  };
}

function set(song, key, text) {
  const value = text.split('\0')[0].trim().slice(0, 512).replace(/[\ud800-\udbff]$/, '');
  if (value) song[key] = key === 'track' ? parseInt(value, 10) || 0 : value;
}

function picture(song, start, end, front = false) {
  if ((!song.art || front) && start < end && end - start <= maxArt) {
    song.art = { ranges: [[start, end - start]] };
  }
}

const id3Fields = new Map([
  ['TIT2', 'title'], ['TPE1', 'artist'], ['TALB', 'album'], ['TRCK', 'track'], ['TPE2', 'albumArtist'],
  ['TT2', 'title'], ['TP1', 'artist'], ['TAL', 'album'], ['TRK', 'track'], ['TP2', 'albumArtist'],
]);

async function id3(read, song, start, limit) {
  const head = await read(start, 10);
  const version = head[3], header = version === 2 ? 6 : 10;
  const end = Math.min(limit, start + 10 + syncSize(head, 6));
  let pos = start + 10;
  if (head[5] & 64) {
    const ext = await read(pos, 4);
    pos += version === 4 ? syncSize(ext, 0) : uint(ext) + 4;
  }
  for (let count = 0; pos + header <= end && count < 1024; count++) {
    const h = await read(pos, header);
    const id = ascii(h, 0, version === 2 ? 3 : 4);
    const size = version === 2 ? uint(h, 3, 3) : version === 4 ? syncSize(h, 4) : uint(h, 4);
    pos += header;
    if (!h[0] || size < 1 || pos + size > end) break;
    const field = id3Fields.get(id);
    if (field || id === 'APIC' || id === 'PIC') {
      const data = await read(pos, Math.min(size, 2048));
      if (field) {
        const decoder = [latin, data[1] === 254 ? be : le, be, utf8][data[0]];
        if (decoder) set(song, field, decoder.decode(data.subarray(1)));
      } else {
        const type = id === 'PIC' ? 4 : data.indexOf(0, 1) + 1;
        const width = [1, 2].includes(data[0]) ? 2 : 1;
        for (let i = type + 1; type && i + width <= data.length; i += width) {
          if (!uint(data, i, width)) {
            picture(song, pos + i + width, pos + size, data[type] === 3);
            break;
          }
        }
      }
    }
    pos += size;
  }
}

const fields = new Map([['TITLE', 'title'], ['ARTIST', 'artist'], ['ALBUM', 'album'],
  ['ALBUMARTIST', 'albumArtist'], ['ALBUM_ARTIST', 'albumArtist'], ['TRACKNUMBER', 'track']]);

async function comments(read, song, start, end, ranges) {
  const number = async i => little(await read(i, 4));
  let pos = start + 4 + await number(start);
  if (pos + 4 > end) return;
  const count = await number(pos);
  pos += 4;
  for (let i = 0; i < Math.min(count, 1024) && pos + 4 <= end; i++) {
    const length = await number(pos);
    pos += 4;
    if (pos + length > end) break;
    const data = await read(pos, Math.min(2048, length));
    const split = data.indexOf(61);
    if (split > 0) {
      const key = ascii(data, 0, split).toUpperCase();
      if (fields.has(key)) set(song, fields.get(key), utf8.decode(data.subarray(split + 1)));
      if ((key === 'METADATA_BLOCK_PICTURE' || key === 'COVERART') && length <= maxArt) {
        song.art = { encoding: key, ranges: ranges(pos + split + 1, length - split - 1) };
      }
    }
    pos += length;
  }
}

async function flac(read, song, size) {
  let pos = 4;
  for (let i = 0; i < 512 && pos + 4 <= size; i++) {
    const header = await read(pos, 4);
    const type = header[0] & 127;
    pos += 4;
    const end = pos + uint(header, 1, 3);
    if (end > size) return;
    if (type === 4) await comments(read, song, pos, end, (at, n) => [[at, n]]);
    if (type === 6) {
      const meta = await read(pos, 8);
      const desc = pos + 8 + uint(meta, 4);
      const at = desc + 24 + uint(await read(desc, 4));
      picture(song, at, end, uint(meta) === 3);
    }
    if (header[0] & 128) break;
    pos = end;
  }
}

// The second Ogg packet holds Vorbis or Opus comments. Map it to file ranges
// so even a picture crossing many pages can be skipped until it becomes visible.
async function ogg(read, song, size) {
  const spans = [];
  let pos = 0, packet = 0, total = 0;
  while (packet < 2 && pos + 27 <= size && spans.length < 256) {
    const h = await read(pos, 27);
    if (ascii(h, 0, 4) !== 'OggS') return;
    const table = await read(pos + 27, h[26]);
    pos += 27 + table.length;
    let span;
    for (const n of table) {
      if (packet === 1 && n) {
        if (!span) {
          span = { pos, begin: total, end: total };
          spans.push(span);
        }
        span.end += n;
        total += n;
      }
      pos += n;
      if (n < 255 && ++packet === 2) break;
    }
  }
  function ranges(at, n) {
    if (at < 0 || at + n > total) throw invalid;
    return spans.filter(s => s.begin < at + n && s.end > at).map(s => {
      const first = Math.max(s.begin, at);
      return [s.pos + first - s.begin, Math.min(at + n, s.end) - first];
    });
  }
  async function chunk(at, n) {
    const out = new Uint8Array(n);
    let cursor = 0;
    for (const [p, length] of ranges(at, n)) {
      out.set(await read(p, length), cursor);
      cursor += length;
    }
    return out;
  }
  const signature = ascii(await chunk(0, 8), 0, 8);
  if (signature === 'OpusTags' || signature.startsWith('\x03vorbis')) {
    await comments(chunk, song, signature === 'OpusTags' ? 8 : 7, total, ranges);
  }
}

async function mp4(read, song, size) {
  const names = new Map([['©nam', 'title'], ['©ART', 'artist'], ['©alb', 'album'], ['aART', 'albumArtist']]);
  let remaining = 1024;
  async function boxes(pos, end, parent) {
    while (pos + 8 <= end && --remaining > 0) {
      const head = await read(pos, 8);
      const id = ascii(head, 4, 4);
      let n = uint(head) || end - pos, body = pos + 8;
      if (n === 1) {
        n = uint(await read(body, 8), 0, 8);
        body += 8;
      }
      const stop = pos + n;
      if (stop < body || stop > end) break;
      const containers = ['', 'moov', 'udta', 'meta', 'ilst'];
      if (containers.includes(parent) && containers.indexOf(id) > containers.indexOf(parent)) {
        await boxes(body + (id === 'meta' ? 4 : 0), stop, id);
      } else if (parent === 'ilst' && (names.has(id) || id === 'covr' || id === 'trkn')) {
        await boxes(body, stop, id);
      } else if (id === 'data' && stop > body + 8) {
        if (parent === 'covr') picture(song, body + 8, stop);
        if (parent === 'trkn' && stop >= body + 12) song.track = uint(await read(body + 10, 2), 0, 2);
        if (names.has(parent)) set(song, names.get(parent), utf8.decode(await read(body + 8, Math.min(2048, stop - body - 8))));
      }
      pos = stop;
    }
  }
  await boxes(0, size, '');
}

async function wave(read, song, size) {
  const names = new Map([['INAM', 'title'], ['IART', 'artist'], ['IPRD', 'album'], ['ITRK', 'track']]);
  async function chunks(pos, end, info) {
    for (let i = 0; pos + 8 <= end && i < 512; i++) {
      const h = await read(pos, 8);
      const id = ascii(h, 0, 4), n = little(h, 4);
      pos += 8;
      if (pos + n > end) return;
      if (!info && id === 'LIST' && ascii(await read(pos, 4), 0, 4) === 'INFO') {
        await chunks(pos + 4, pos + n, true);
      } else if (info && names.has(id)) {
        set(song, names.get(id), utf8.decode(await read(pos, Math.min(n, 2048))));
      } else if (id.toLowerCase() === 'id3 ') {
        await id3(read, song, pos, pos + n);
      }
      pos += n + (n & 1);
    }
  }
  await chunks(12, size, false);
}

// WebM uses EBML variable-width sizes. Jump over clusters rather than
// following individual audio blocks.
async function webm(read, song, size) {
  const containers = new Set([0x18538067, 0x1254c367, 0x7373, 0x67c8, 0x1941a469, 0x61a7, 0x1549a966]);
  let remaining = 1024;
  async function elements(pos, end, depth) {
    let key, value, mime, attachment;
    while (pos + 2 <= end && --remaining > 0 && depth < 8) {
      const h = await read(pos, Math.min(12, end - pos));
      const idWidth = Math.clz32(h[0]) - 23;
      if (idWidth > 4 || idWidth >= h.length) break;
      const id = uint(h, 0, idWidth);
      const width = Math.clz32(h[idWidth]) - 23;
      if (width > 8 || width + idWidth > h.length) break;
      const mask = 255 >> width;
      let n = h[idWidth] & mask;
      let unknown = n === mask;
      for (let i = 1; i < width; i++) {
        n = n * 256 + h[idWidth + i];
        unknown &&= h[idWidth + i] === 255;
      }
      pos += idWidth + width;
      const stop = unknown ? end : pos + n;
      if (stop > end) break;
      if (containers.has(id)) await elements(pos, stop, depth + 1);
      if ([0x45a3, 0x4487, 0x4660, 0x7ba9].includes(id)) {
        const text = utf8.decode(await read(pos, Math.min(stop - pos, 2048)));
        if (id === 0x45a3) key = text.toUpperCase();
        if (id === 0x4487) value = text;
        if (id === 0x4660) mime = text;
        if (id === 0x7ba9) set(song, 'title', text);
      }
      if (id === 0x465c) attachment = [pos, stop];
      pos = stop;
    }
    if (fields.has(key) && value) set(song, fields.get(key), value);
    if (attachment && mime?.startsWith('image/')) picture(song, ...attachment);
  }
  await elements(0, size, 0);
}

export async function metadata(file, call) {
  const song = { ...fallback(file), size: file.size, time: file.time };
  const read = reader(file, call);
  if (file.size < 12) return song;
  try {
    const h = await read(0, 12);
    const magic = ascii(h, 0, 4);
    if (magic.startsWith('ID3')) await id3(read, song, 0, file.size);
    else if (magic === 'fLaC') await flac(read, song, file.size);
    else if (magic === 'OggS') await ogg(read, song, file.size);
    else if (magic === 'RIFF') await wave(read, song, file.size);
    else if (uint(h) === 0x1a45dfa3) await webm(read, song, file.size);
    else if (ascii(h, 4, 4) === 'ftyp') await mp4(read, song, file.size);
    else if (file.size >= 128 && /\.mp3$/i.test(file.path)) {
      const tail = await read(file.size - 128, 128);
      if (ascii(tail, 0, 3) === 'TAG') {
        for (const [i, name] of ['title', 'artist', 'album'].entries()) {
          set(song, name, latin.decode(tail.subarray(3 + 30 * i, 33 + 30 * i)));
        }
      }
    }
  } catch (error) {
    if (error !== invalid) throw error;
  }
  return song;
}

export async function cover({ device, path, art }, call) {
  if (!Array.isArray(art?.ranges) || art.ranges.length > 256) throw invalid;
  let left = maxArt;
  for (const [offset, length] of art.ranges) {
    if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(length) ||
        length <= 0 || (left -= length) < 0) throw invalid;
    const stream = await nodi.files.read({ device, path, offset, length }, call);
    try {
      let remaining = length;
      while (remaining) {
        const chunk = await stream.read();
        if (!chunk) throw invalid;
        await call.write(chunk.subarray(0, remaining));
        remaining -= Math.min(chunk.length, remaining);
      }
    } finally {
      await stream.close();
    }
  }
}
