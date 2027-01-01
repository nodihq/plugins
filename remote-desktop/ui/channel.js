// Raw channel adapter bridging a Nodi two-way stream (nodi.devices.open) to
// noVNC's Websock.attach(rawChannel) contract verified against core/websock.js.

const MAX_WRITE_QUEUE_BYTES = 4 << 20;

export class NodiChannel {
  #conn;
  #onIncoming;
  #started = false;
  #closed = false;
  #writeQueue = [];
  #queuedBytes = 0;
  #writing = false;

  constructor(connection, { onIncoming = null } = {}) {
    this.#conn = connection;
    this.#onIncoming = onIncoming;
    this.binaryType = 'arraybuffer';
    this.protocol = '';
    this.readyState = 'connecting';
    this.onmessage = null;
    this.onopen = null;
    this.onclose = null;
    this.onerror = null;
    this.lastError = null;
    this.remoteClosed = false;
  }

  /**
   * Transitions the channel to open and begins reading from the Nodi stream.
   * Call this only after RFB has attached its event handlers.
   */
  start() {
    if (this.#started || this.#closed) return;
    this.#started = true;
    this.readyState = 'open';
    try {
      this.onopen?.();
    } catch (err) {
      this.lastError = err;
      this.close(1006, '');
      return;
    }
    this.#readLoop();
  }

  send(data) {
    if (this.#closed || this.readyState !== 'open') return;

    // Websock.flush() passes a view into its reusable send buffer and resets
    // its length immediately, so we must copy the bytes synchronously.
    let copy;
    if (data instanceof Uint8Array) {
      copy = data.slice();
    } else if (ArrayBuffer.isView(data)) {
      copy = new Uint8Array(data.buffer, data.byteOffset, data.byteLength).slice();
    } else if (data instanceof ArrayBuffer) {
      copy = new Uint8Array(data.slice(0));
    } else {
      throw new TypeError('Unsupported binary payload');
    }

    if (copy.byteLength === 0) return;
    if (this.#queuedBytes + copy.byteLength > MAX_WRITE_QUEUE_BYTES) {
      this.#fail(new Error('Send queue limit exceeded'));
      return;
    }
    this.#writeQueue.push(copy);
    this.#queuedBytes += copy.byteLength;
    if (!this.#writing) {
      this.#drainWrites();
    }
  }

  close(code = 1000, reason = '') {
    if (this.#closed) return;
    this.#closed = true;
    this.readyState = 'closed';
    this.#writeQueue.length = 0;
    this.#queuedBytes = 0;
    try {
      this.#conn.close();
    } catch {
      // Closing an already ended connection is safe to ignore.
    }
    const handler = this.onclose;
    this.onmessage = null;
    queueMicrotask(() => {
      handler?.({ code, reason, wasClean: code === 1000 });
    });
  }

  async #drainWrites() {
    this.#writing = true;
    try {
      while (!this.#closed && this.#writeQueue.length > 0) {
        const chunk = this.#writeQueue.shift();
        this.#queuedBytes -= chunk.byteLength;
        await this.#conn.write(chunk);
      }
    } catch (err) {
      this.#fail(err);
    } finally {
      this.#writing = false;
    }
  }

  async #readLoop() {
    try {
      for (;;) {
        const chunk = await this.#conn.read();
        if (chunk === null) {
          if (!this.#closed) {
            this.remoteClosed = true;
            this.close(1000, '');
          }
          return;
        }
        if (this.#closed) return;
        if (chunk.byteLength === 0) continue;
        if (this.#onIncoming && this.#onIncoming(chunk) === false) {
          return;
        }
        if (this.#closed) return;
        const buffer = chunk.byteOffset === 0 && chunk.byteLength === chunk.buffer.byteLength
          ? chunk.buffer
          : chunk.buffer.slice(chunk.byteOffset, chunk.byteOffset + chunk.byteLength);
        this.onmessage?.({ data: buffer });
      }
    } catch (err) {
      this.#fail(err);
    }
  }

  #fail(err) {
    if (this.#closed) return;
    this.lastError = err;
    try {
      this.onerror?.(err);
    } catch {
      // Keep closing cleanly.
    }
    this.close(1006, '');
  }
}
