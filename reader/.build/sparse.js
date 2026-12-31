// Used only by the PDF.js worker. A range transport alone still allocates a
// file-sized typed array. Store independent chunks instead, including for
// multi-chunk responses, so dropping a chunk frees its backing store.
class SparseBytes {
  chunks = new Map();

  constructor(length, size, loaded) {
    this.length = this.byteLength = length;
    this.size = size;
    this.loaded = loaded;
    self.addEventListener('message', event => {
      if (event.data !== 'reader:trim') return;
      event.stopImmediatePropagation();
      // Sent only between operations, never while a parser is waiting on a
      // set of ranges. Keep the most recent 16 MiB and the header.
      for (const index of this.chunks.keys()) {
        if (this.chunks.size * size <= 16 * 1024 * 1024) break;
        if (index === 0) continue;
        this.chunks.delete(index);
        this.loaded.delete(index);
      }
    }, true);
  }

  set(bytes, start) {
    for (let i = 0; i < bytes.length; i += this.size) {
      this.chunks.set((start + i) / this.size, bytes.slice(i, i + this.size));
    }
  }

  at(position) {
    return this.chunks.get(Math.floor(position / this.size))[position % this.size];
  }

  subarray(start, end) {
    const out = new Uint8Array(Math.max(0, Math.min(end, this.length) - start));
    let written = 0;
    while (written < out.length) {
      const pos = start + written;
      const block = this.chunks.get(Math.floor(pos / this.size));
      const offset = pos % this.size;
      const count = Math.min(out.length - written, block.length - offset);
      out.set(block.subarray(offset, offset + count), written);
      written += count;
    }
    return out;
  }
}
