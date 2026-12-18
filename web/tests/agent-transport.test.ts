// Bundle with the checkout's Vite/esbuild dependency before running with node --test.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AgentRunner } from '../src/ai/agent';
import type { AiPanel } from '../src/ai/panel';

type Request = { path: string; payload: Record<string, unknown> };
const fakePanel = (): AiPanel => new Proxy({}, { get: () => () => {} }) as AiPanel;
const sse = (id: string, content: string) => new Response(content, {
  headers: { 'Content-Type': 'text/event-stream', 'x-run-id': id },
});
const done = 'id: 1\ndata: {"type":"done","text":""}\n\n';
const make = () => new AgentRunner({ base: 'http://127.0.0.1/app/', getSid: () => 'test-session', panel: fakePanel() });
function wire(fn: (record: Request, init?: RequestInit) => Promise<Response>) {
  const oldFetch = globalThis.fetch;
  const oldWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
  Object.defineProperty(globalThis, 'window', { configurable: true, value: globalThis });
  globalThis.fetch = async (input, init) => fn({
    path: new URL(String(input)).pathname,
    payload: JSON.parse(String(init?.body)),
  }, init);
  return () => {
    globalThis.fetch = oldFetch;
    if (oldWindow) Object.defineProperty(globalThis, 'window', oldWindow);
    else Reflect.deleteProperty(globalThis, 'window');
  };
}

test('stop is bound to the pending request before the initial headers arrive', async () => {
  const calls: Request[] = [];
  const restore = wire(async (call, init) => {
    calls.push(call);
    if (call.path.endsWith('/decide')) return new Response(null, { status: 204 });
    return new Promise((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true });
    });
  });
  try {
    const runner = make();
    const run = runner.run('local fixture');
    runner.stop();
    await run;
    assert.equal(calls[0].path, '/app/api/ai/agent');
    assert.deepEqual(calls[1], {
      path: '/app/api/ai/agent/decide',
      payload: { decision: 'stop', sid: 'test-session', requestId: calls[0].payload.requestId },
    });
    assert.ok(calls[0].payload.requestId);
    assert.equal(runner.isBusy, false);
  } finally { restore(); }
});

test('lost initial headers retry the same request ID, then a lost stream resumes only', async () => {
  const calls: Request[] = [];
  const restore = wire(async (call) => {
    calls.push(call);
    if (calls.length === 1) throw new TypeError('local initial transport interruption');
    if (calls.length === 2) return sse('fixture-run', 'id: 1\ndata: {not-json}\n\n');
    return sse('fixture-run', done);
  });
  try {
    const runner = make();
    await runner.run('local fixture');
    assert.deepEqual(calls.map((call) => call.path), [
      '/app/api/ai/agent', '/app/api/ai/agent', '/app/api/ai/agent/resume',
    ]);
    const requestId = calls[0].payload.requestId;
    assert.ok(requestId);
    assert.equal(calls[1].payload.requestId, requestId);
    assert.deepEqual(calls[2].payload, {
      sid: 'test-session', runId: 'fixture-run', requestId, afterSeq: 0,
    });
    assert.equal(runner.isBusy, false);
  } finally { restore(); }
});

test('forgetting an active conversation stops it and ignores buffered output', async () => {
  const calls: Request[] = [], received: string[] = [];
  let ready!: () => void;
  const first = new Promise<void>((resolve) => { ready = resolve; });
  const encoder = new TextEncoder();
  let stream!: ReadableStreamDefaultController<Uint8Array>;
  const body = new ReadableStream<Uint8Array>({ start(controller) { stream = controller; } });
  const panel = new Proxy(fakePanel(), { get(obj, key) {
    if (key === 'appendMarkdown') return (delta: string) => { received.push(delta); ready(); };
    return Reflect.get(obj, key);
  }});
  const restore = wire(async (call) => {
    calls.push(call);
    if (call.path.endsWith('/decide')) return new Response(null, { status: 204 });
    return new Response(body, { headers: { 'x-run-id': 'original', 'x-conversation-id': 'deleted' } });
  });
  try {
    const runner = new AgentRunner({ base: 'http://127.0.0.1/app/', getSid: () => 'test-session', panel });
    const run = runner.run('local fixture');
    stream.enqueue(encoder.encode('id: 1\ndata: {"type":"md","text":"before delete"}\n\n'));
    await first;
    runner.forgetConversation();
    stream.enqueue(encoder.encode('id: 2\ndata: {"type":"md","text":"late text"}\n\nid: 3\ndata: {"type":"done"}\n\n'));
    stream.close();
    await run;
    assert.deepEqual(received, ['before delete']);
    assert.deepEqual(calls[1], { path: '/app/api/ai/agent/decide', payload: { runId: 'original', decision: 'stop' } });
    assert.equal(runner.conversationId, '');
    assert.equal(runner.isBusy, false);
  } finally { restore(); }
});

test('a failed resume closes pending approval UI without sending a decision', async () => {
  const calls: Request[] = [];
  let closed = 0, dismiss!: (answer: null) => void;
  const pending = new Promise<null>((resolve) => { dismiss = resolve; });
  const panel = new Proxy(fakePanel(), { get(obj, key) {
    if (key === 'addCommand') return () => ({ view: { markDone() { closed++; dismiss(null); } }, answer: pending });
    return Reflect.get(obj, key);
  }});
  const restore = wire(async (call) => {
    calls.push(call);
    return calls.length === 1
      ? sse('original', 'id: 1\ndata: {"type":"command","step":1,"runId":"original","needsApproval":true}\n\n')
      : new Response(null, { status: 404 });
  });
  try {
    const runner = new AgentRunner({ base: 'http://127.0.0.1/app/', getSid: () => 'test-session', panel });
    await runner.run('local fixture');
    assert.equal(closed, 1);
    assert.equal(runner.isBusy, false);
    assert.deepEqual(calls.map(c => c.path), ['/app/api/ai/agent', '/app/api/ai/agent/resume']);
  } finally { restore(); }
});
