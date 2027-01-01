/** One xterm write is in flight at a time. Never reuse a page before its write callback. */
export const WRITE_CHUNK_BYTES = 32 * 1024;
const MAX_PENDING_BYTES = 8 * 1024 * 1024;

interface Page {
  bytes: Uint8Array;
  used: number;
  /** Only our private coalescing buffers may be recycled; never mutate a WS frame. */
  owned: boolean;
}

/**
 * Bounded binary FIFO shared by live output and replay. Store full pages of an
 * immutable WebSocket payload as views until consumed; coalesce tiny frames to avoid pinning
 * thousands of buffers. Only the last page can be short.
 */
export class TerminalOutputQueue {
  private pages: Page[] = [];
  private spare?: Uint8Array;
  byteLength = 0;

  enqueue(data: Uint8Array): boolean {
    if (this.byteLength + data.length > MAX_PENDING_BYTES) return false;
    // Messages arrive as one fresh ArrayBuffer with a one-byte protocol header.
    // A small slice of a huge unrelated backing store must be copied, not pinned.
    const borrow = data.buffer.byteLength <= data.byteLength + 1;
    let offset = 0;
    while (offset < data.length) {
      let tail = this.pages[this.pages.length - 1];
      if (!tail || tail.used === WRITE_CHUNK_BYTES) {
        if (borrow && data.length - offset >= WRITE_CHUNK_BYTES) {
          const bytes = data.subarray(offset, offset + WRITE_CHUNK_BYTES);
          this.pages.push({ bytes, owned: false, used: WRITE_CHUNK_BYTES });
          offset += WRITE_CHUNK_BYTES;
          continue;
        }
        tail = { bytes: this.spare ?? new Uint8Array(WRITE_CHUNK_BYTES), owned: true, used: 0 };
        this.spare = undefined;
        this.pages.push(tail);
      }
      const n = Math.min(WRITE_CHUNK_BYTES - tail.used, data.length - offset);
      tail.bytes.set(offset === 0 && n === data.length ? data : data.subarray(offset, offset + n), tail.used);
      tail.used += n;
      offset += n;
    }
    this.byteLength += data.length;
    return true;
  }

  take(): Page | undefined {
    // 8 MiB / 32 KiB = at most 256 entries, regardless of frame count.
    const page = this.pages.shift();
    if (!page) return;
    this.byteLength -= page.used;
    if (!page.owned) {
      // Keep xterm's parser input in the same aligned 32 KiB layout as before.
      // Copy just-in-time, after the previous write's callback returned its
      // staging slab; one 4 MiB replay no longer allocates a second 4 MiB heap.
      const aligned = this.spare ?? new Uint8Array(WRITE_CHUNK_BYTES);
      this.spare = undefined;
      aligned.set(page.bytes);
      page.bytes = aligned;
      page.owned = true;
    }
    return page;
  }

  recycle(page: Page): void {
    if (page.owned && !this.spare) this.spare = page.bytes;
  }

  clear(): void {
    this.pages = [];
    this.spare = undefined;
    this.byteLength = 0;
  }
}
