// cargo build --manifest-path rust/Cargo.toml && node --test tools/verify-ai-provider.ts (Node 24)
// Only a temporary local instance and an in-process loopback provider are used.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, readdir, rename, rm } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const binary = process.env.WEBTERM_BIN ?? fileURLToPath(new URL('../rust/target/debug/nas-webterm', import.meta.url));
const loopback = '127.0.0.1';
async function listen(server: Server): Promise<number> {
  server.listen(0, loopback);
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  return address.port;
}

test('AI provider: real Rust service and curl against a loopback fixture', { timeout: 30000 }, async t => {
  const home = await mkdtemp(join(tmpdir(), 'webterm-provider-'));
  const fixtureKey = 'only-for-local-provider-tests';
  const bodies: Record<string, unknown>[] = [];
  let mode = 'reply';
  let reached = false;
  let disconnected = false;
  const provider = createServer(async (req, res) => {
    if (req.url !== '/v1/chat/completions' || req.headers.authorization !== 'Bearer ' + fixtureKey) {
      res.writeHead(403).end();
      return;
    }
    let raw = '';
    req.setEncoding('utf8');
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    bodies.push(body);
    if (mode === 'stall') {
      reached = true;
      res.on('close', () => { disconnected = true; });
      return;
    }
    if (mode === 'error') {
      res.writeHead(401).end(JSON.stringify({ error: { message: '401 invalid API key ' + fixtureKey } }));
      return;
    }
    if (!body.stream) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ finish_reason: 'stop', message: {
        content: 'fixture-answer', reasoning_content: 'fixture-analysis',
      } }] }, null, 2));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    if (mode === 'multiline') {
      // One JSON object, two data fields. A CR-only separator and UTF-8 BOM
      // are legal; also exercise a split CRLF and ignored keep-alives.
      res.write('\uFEFF: ping\r');
      return res.end('\ntrace-id: fixture\revent: gateway\revent: message\rdata: {"choices":[\rdata: {"delta":{"content":"多行回复"},"finish_reason":"stop"}]}\r\rdata: [DONE]\r\r');
    }
    if (mode === 'incomplete-frame') {
      // JSON and finish_reason are complete but dispatching blank line is not.
      return res.end('data: {"choices":[{"delta":{"content":"undispatched"},"finish_reason":"stop"}]}\n');
    }
    if (mode === 'json-error') {
      return res.end(JSON.stringify({ error: { message: 'pretty fixture error ' + fixtureKey } }, null, 2));
    }
    res.write(': keep-alive\n\ndata: {"choices":[{"delta":{"content":"fixture-answer"}}]}\n\n');
    if (mode === 'partial') return res.end();
    if (mode === 'length') return res.end('data: {"choices":[{"finish_reason":"length"}]}\n\ndata: [DONE]\n\n');
    res.end('data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
  });
  const port = await listen(provider);
  const reserve = createServer();
  const appPort = await listen(reserve);
  reserve.close();
  await once(reserve, 'close');
  const base = 'http://' + loopback + ':' + appPort + '/app/provider-test/api/';
  const endpoint = 'http://' + loopback + ':' + port + '/v1';
  const app = spawn(binary, [
    '--host', loopback, '--port', String(appPort), '--gateway-prefix', '/app/provider-test',
    '--require-admin', 'false', '--ai-config', join(home, 'ai.json'),
    '--ui-dir', home, '--cwd', home, '--shell', '/bin/sh',
  ], {
    env: { PATH: process.env.PATH, HOME: home, TMPDIR: home, NO_PROXY: loopback, no_proxy: loopback },
    stdio: 'ignore',
  });
  t.after(async () => {
    if (app.pid && app.exitCode === null && app.signalCode === null) {
      const stopped = once(app, 'exit');
      app.kill();
      await stopped;
    }
    provider.closeAllConnections();
    provider.close();
    await rm(home, { recursive: true, force: true });
  });
  await once(app, 'spawn');
  const post = (path: string, data: object) => fetch(base + path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(data),
    signal: AbortSignal.timeout(5000),
  });
  const save = async (data: object) => {
    const result = await post('ai/config', data);
    assert.equal(result.status, 200);
    return (await result.json()).data;
  };
  const waitFor = async (condition: () => Promise<boolean> | boolean) => {
    for (let i = 0; i < 120; i++) {
      if (await condition()) return;
      await delay(20);
    }
    assert.fail('Timed out waiting for local fixture');
  };
  await waitFor(async () => (await fetch(base + 'healthz').catch(() => null))?.ok === true);
  await save({ enabled: true, model: 'deepseek-flash', baseUrl: endpoint, apiKey: fixtureKey,
    memoryEnabled: false, includeContext: false });
  const sid = (await (await post('sessions', {})).json()).data.id;
  assert.ok(sid);
  let counter = 0;
  const agent = async (requestId = 'local-' + (++counter)) => {
    const response = await post('ai/agent', { sid, text: 'local fixture', requestId });
    assert.equal(response.status, 200);
    const lines = (await response.text()).split('\n').filter(line => line.startsWith('data:'));
    return lines.map(line => JSON.parse(line.slice(5)));
  };

  await t.test('short probe disables thinking and never reuses a key at a changed endpoint', async () => {
    assert.equal((await post('ai/test', { baseUrl: endpoint + '/other' })).status, 400);
    assert.equal(bodies.length, 0);
    const reply = await post('ai/test', {});
    assert.equal(reply.status, 200);
    assert.equal((await reply.json()).data.reply, 'fixture-answer');
    assert.deepEqual(bodies[0].thinking, { type: 'disabled' });
    assert.equal(bodies[0].reasoning_effort, undefined);
    mode = 'error';
    const failure = await post('ai/test', {});
    assert.equal(failure.status, 502);
    assert.ok(!(await failure.text()).includes(fixtureKey));
    mode = 'reply';
  });
  await t.test('low, high and max reach Chat Completions; disabling thinking removes effort', async () => {
    for (const effort of ['low', 'high', 'max', 'disabled']) {
      await save({ reasoningEffort: effort });
      const frames = await agent();
      assert.ok(frames.some(frame => frame.type === 'md' && frame.text === 'fixture-answer'));
      assert.ok(frames.some(frame => frame.type === 'done'));
      const body = bodies.at(-1)!;
      const disabled = effort === 'disabled';
      assert.deepEqual(body.thinking, { type: disabled ? 'disabled' : 'enabled' });
      assert.equal(body.reasoning_effort, disabled ? undefined : effort);
      assert.equal(Object.hasOwn(body, 'temperature'), disabled);
    }
  });
  await t.test('multiline SSE dispatches exactly once through both provider probe and Agent', async () => {
    mode = 'multiline';
    const reply = await post('ai/test', {});
    assert.equal(reply.status, 200);
    assert.equal((await reply.json()).data.reply, '多行回复');
    const frames = await agent();
    assert.equal(frames.filter(f => f.type === 'md').map(f => f.text).join(''), '多行回复');
    assert.ok(frames.some(f => f.type === 'done'));
    mode = 'reply';
  });
  await t.test('incomplete final SSE frame is never shown as a completed reply', async () => {
    mode = 'incomplete-frame';
    assert.equal((await post('ai/test', {})).status, 502);
    const frames = await agent();
    assert.ok(frames.some(f => f.type === 'error'));
    assert.ok(!frames.some(f => f.type === 'md' || f.type === 'command' || f.type === 'exec'));
    mode = 'reply';
  });
  await t.test('pretty upstream JSON errors on stream requests are reported and redacted', async () => {
    mode = 'json-error';
    const failure = await post('ai/test', {});
    assert.equal(failure.status, 502);
    const error = (await failure.json()).error;
    assert.match(error, /pretty fixture error/);
    assert.ok(!error.includes(fixtureKey));
    mode = 'reply';
  });
  await t.test('failed history delete/clear preserve entries; retry succeeds and persists', async () => {
    const history = base + 'ai/history';
    const list = async () => (await (await fetch(history)).json()).data.items;
    const before = await list();
    assert.ok(before.length > 1);
    const path = join(home, 'ai-history.json');
    const backup = path + '.fixture-backup';
    await rename(path, backup);
    await mkdir(path); // force atomic rename to fail on any UID
    try {
      for (const url of [history + '/' + before[0].id, history]) {
        const res = await fetch(url, { method: 'DELETE' });
        assert.equal(res.status, 500);
        assert.equal((await res.json()).code, 'history_write_failed');
        assert.deepEqual(await list(), before);
      }
    } finally {
      await rm(path, { recursive: true });
      await rename(backup, path);
    }
    const target = history + '/' + before[0].id;
    assert.equal((await fetch(target, { method: 'DELETE' })).status, 200);
    assert.equal((await fetch(target, { method: 'DELETE' })).status, 404);
    assert.equal((await fetch(history, { method: 'DELETE' })).status, 200);
    assert.deepEqual(await list(), []);
    assert.deepEqual(JSON.parse(await readFile(path, 'utf8')), []);
  });
  await t.test('generic model receives no proprietary fields and non-streamed JSON renders', async () => {
    const changed = await save({ model: 'generic', stream: false });
    assert.equal(changed.reasoningEffort, '');
    const frames = await agent();
    const body = bodies.at(-1)!;
    assert.equal(body.thinking, undefined);
    assert.equal(body.reasoning_effort, undefined);
    assert.equal(body.stream, false);
    assert.ok(frames.some(frame => frame.type === 'thinking' && frame.text === 'fixture-analysis'));
    assert.ok(frames.some(frame => frame.type === 'md' && frame.text === 'fixture-answer'));
    assert.ok(frames.some(frame => frame.type === 'done'));
  });
  await t.test('truncated stream and token-limit stop are both errors', async () => {
    await save({ stream: true });
    for (mode of ['partial', 'length']) {
      const frames = await agent();
      assert.ok(frames.some(frame => frame.type === 'error'));
      assert.ok(!frames.some(frame => frame.type === 'exec'));
    }
  });
  await t.test('cancel before first byte closes the provider socket and removes the curl config', async () => {
    mode = 'stall';
    const requestId = 'cancel-before-first-byte';
    const pending = agent(requestId);
    await waitFor(() => reached);
    assert.equal((await post('ai/agent/decide', { decision: 'stop', sid, requestId })).status, 200);
    await pending;
    await waitFor(() => disconnected);
    await waitFor(async () => !(await readdir(home)).some(name => name.startsWith('.nas-webterm-ai-')));
  });
});
