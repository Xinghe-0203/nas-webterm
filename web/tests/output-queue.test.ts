import assert from 'node:assert/strict';
import test from 'node:test';
import { TerminalOutputQueue, WRITE_CHUNK_BYTES as N } from '../src/output-queue.ts';

test('64 KiB WebSocket replay borrows two immutable pages without a payload copy', () => {
  const wire = new Uint8Array(2 * N + 1);
  wire[N + 1] = 23;
  const q = new TerminalOutputQueue();
  assert.equal(q.enqueue(wire.subarray(1)), true);
  for (let i = 0; i < 2; i++) {
    const p = q.take()!;
    assert.equal(p.bytes.buffer, wire.buffer);
    assert.equal(p.bytes.byteOffset, 1 + i * N);
    assert.equal(p.used, N);
    q.recycle(p);
  }
  q.enqueue(Uint8Array.of(91));
  assert.notEqual(q.take()!.bytes.buffer, wire.buffer);
  assert.equal(wire[N + 1], 23);
});

test('short busy frames reuse bounded slabs, never the page still being parsed', () => {
  const q = new TerminalOutputQueue();
  const seen = new Set<ArrayBufferLike>();
  let parsing: ReturnType<typeof q.take>;
  for (let i = 0; i < 4096; i++) {
    q.enqueue(Uint8Array.of(i & 255));
    const p = q.take()!;
    seen.add(p.bytes.buffer);
    if (parsing) {
      assert.notEqual(p.bytes.buffer, parsing.bytes.buffer);
      assert.equal(parsing.bytes[0], (i - 1) & 255);
      q.recycle(parsing);
    }
    parsing = p;
  }
  assert.equal(seen.size, 2);
});

test('accept at most 8 MiB pending, reject atomically, clear without stale bytes', () => {
  const q = new TerminalOutputQueue();
  const frame = new Uint8Array(64 * 1024 + 1).subarray(1);
  for (let i = 0; i < 128; i++) assert.equal(q.enqueue(frame), true);
  assert.equal(q.byteLength, 8 * 1024 * 1024);
  assert.equal(q.enqueue(Uint8Array.of(8)), false);
  assert.equal(q.byteLength, 8 * 1024 * 1024);
  q.clear();
  assert.equal(q.take(), undefined);
  assert.equal(q.byteLength, 0);
  q.enqueue(Uint8Array.of(77));
  assert.equal(q.take()?.bytes[0], 77);
});

test('mixed short/large frames preserve byte order across every parse boundary', () => {
  const q = new TerminalOutputQueue();
  const result: Uint8Array[] = [], expected: Uint8Array[] = [];
  let state = 17;
  const rand = () => (state = (Math.imul(state, 1664525) + 1013904223) >>> 0);
  function read() {
    const p = q.take();
    if (!p) return false;
    result.push(p.bytes.slice(0, p.used)); q.recycle(p); return true;
  }
  for (let i = 0; i < 300; i++) {
    const n = [0, 1, N - 1, N, N + 1, 2 * N][rand() % 6];
    const wire = new Uint8Array(n + 1);
    for (let j = 1; j <= n; j++) wire[j] = rand() & 255;
    expected.push(wire.subarray(1));
    assert.equal(q.enqueue(wire.subarray(1)), true);
    if (rand() % 3) read();
  }
  while (read()) { /* drain */ }
  assert.deepEqual(Buffer.concat(result), Buffer.concat(expected));
});

test('a small window into an oversized backing store is copied, not pinned', () => {
  const wire = new Uint8Array(N * 32);
  const q = new TerminalOutputQueue();
  q.enqueue(wire.subarray(N, 2 * N));
  assert.notEqual(q.take()!.bytes.buffer, wire.buffer);
});
