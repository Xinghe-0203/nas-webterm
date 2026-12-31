// Run with node --test tools/verify-agent-stream.mjs after npm ci in web/.
import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const esbuild = require('../web/node_modules/esbuild');
const bundle = esbuild.buildSync({
  entryPoints: [fileURLToPath(new URL('../web/src/ai/agent.ts', import.meta.url))],
  bundle: true, write: false, format: 'esm',
}).outputFiles[0].text;
const { AgentRunner } = await import('data:text/javascript;base64,' + Buffer.from(bundle).toString('base64'));
globalThis.window = globalThis;
globalThis.location = new URL("http://127.0.0.1/"); // Match the browser origin in the API wrapper.

function response(id, events) {
  return new Response(events.map(([seq, data]) =>
    'id: ' + seq + '\ndata: ' + JSON.stringify(data) + '\n\n').join(''),
    { headers: { 'x-run-id': id } });
}

function fixture() {
  const pending = Promise.withResolvers();
  const view = { markDone() {}, markStopped() {}, markRunning() {}, setOutput() {}, markSkipped() {}, markError() {} };
  const notices = [];
  // 面板接口要覆盖 agent.ts 实际会调到的全部方法（2026-12 新增了
  // endAllThinking / appendMarkdown 等；缺一个就会在 done 分支里抛 TypeError，
  // 任务重试 6 次后失败）。
  const panel = {
    addUser() {},
    startAssistant() {},
    appendMarkdown() {},
    endAssistant() {},
    setStatus() {},
    setScope() {},
    startThinking() {},
    appendThinking() {},
    endThinking() {},
    endAllThinking() {},
    finish() {},
    reset() {},
    renderConversation() {},
    addNotice(message) { notices.push(message); },
    addCommand() { return { view, answer: pending.promise }; },
  };
  return { runner: new AgentRunner({ base: '/', getSid: () => 'sid', panel }), pending, notices };
}

test('EOF resumes the same task after the pending card without waiting for a click', async t => {
  const calls = [];
  const { runner, pending } = fixture();
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    calls.push({ url: _url, ...JSON.parse(init.body) });
    return calls.length === 1
      ? response('original', [[1, { type: 'command', step: 3, runId: 'original', needsApproval: true }]])
      : response('original', [[2, { type: 'done' }]]);
  });
  await runner.run('record only');
  pending.resolve({ decision: 'skip' });
  await Promise.resolve();
  assert.equal(calls.length, 2);
  assert.equal(calls[1].url, '/api/ai/agent/resume');
  assert.equal(calls[1].runId, 'original');
  assert.equal(calls[1].afterSeq, 1);
  assert.equal(calls[1].requestId, calls[0].requestId);
  assert.equal(runner.isBusy, false);
});

test('an old fetch settling after stop cannot finish the new task', async t => {
  const first = Promise.withResolvers(), second = Promise.withResolvers();
  const { runner, notices } = fixture();
  let calls = 0;
  t.mock.method(globalThis, 'fetch', (url) => {
    if (String(url).endsWith('/decide')) return Promise.resolve(Response.json({ ok: true }));
    return ++calls === 1 ? first.promise : second.promise;
  });
  const old = runner.run('old');
  runner.stop();
  const current = runner.run('current');
  first.resolve(response('old', [[1, { type: 'done' }]]));
  await old;
  assert.equal(runner.isBusy, true);
  second.resolve(response('current', [[1, { type: 'done' }]]));
  await current;
  assert.equal(runner.isBusy, false);
  assert.equal(notices.length, 1);
});

test('lost first response only looks up the request and reports a missing task', async t => {
  const calls = [];
  const { runner, notices } = fixture();
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    calls.push({ url, ...JSON.parse(init.body) });
    if (calls.length === 1) throw new Error('connection lost');
    return new Response('original task expired', { status: 404 });
  });
  await runner.run('record only');
  assert.deepEqual(calls.map(c => c.url), ['/api/ai/agent', '/api/ai/agent/resume']);
  assert.equal(calls[0].requestId, calls[1].requestId);
  assert.match(notices[0], /expired/);
});

test('late history restore cannot reopen a conversation after reset', async t => {
  const lookup = Promise.withResolvers();
  const saved = new Map([['nas-webterm.aiConversation', 'previous']]);
  const storage = globalThis.localStorage;
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true, value: {
      getItem: key => saved.get(key),
      removeItem: key => saved.delete(key),
      setItem: (key, value) => saved.set(key, value),
    },
  });
  t.after(() => Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: storage }));
  t.mock.method(globalThis, 'fetch', () => lookup.promise);
  const { runner } = fixture();
  const restore = runner.restoreLast();
  runner.reset();
  lookup.resolve(Response.json({ ok: true, data: { id: 'previous', turns: [] } }));
  await restore;
  assert.equal(runner.conversationId, '');
  assert.equal(saved.size, 0);
});
