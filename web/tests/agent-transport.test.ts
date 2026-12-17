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
