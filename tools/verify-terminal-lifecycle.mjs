#!/usr/bin/env node
// Real Rust + Chromium terminal lifecycle, with local browser fault injection only.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';

const BASE = new URL(process.argv[2] || 'http://127.0.0.1:18086/app/nas-webterm/');
assert.match(BASE.hostname, /^(127\.0\.0\.1|localhost|\[::1\])$/, 'must use a loopback fixture');
const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));
async function waitFor(fn, name, timeout = 10_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const result = await fn();
    if (result) return result;
    await sleep(80);
  }
  throw new Error('timed out: ' + name);
}
const portProbe = createServer().listen(0, '127.0.0.1');
await once(portProbe, 'listening');
const { port } = portProbe.address();
await new Promise(resolve => portProbe.close(resolve));
const endpoint = 'http://127.0.0.1:' + port;
const profile = await mkdtemp(join(tmpdir(), 'wt-lifecycle-'));
const chrome = spawn(process.env.CHROME_BIN || 'chromium', [
  '--headless=new', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage',
  '--no-first-run', '--no-default-browser-check', '--disable-background-networking',
  '--remote-debugging-port=' + port, '--user-data-dir=' + profile, 'about:blank',
], { stdio: 'ignore' });
let spawnError;
chrome.on('error', error => { spawnError = error; });

let ws;
let id = 0;
const pending = new Map();
try {
  const target = await waitFor(async () => {
    if (spawnError) throw spawnError;
    if (chrome.exitCode !== null) throw new Error('Chromium exited: ' + chrome.exitCode);
    try {
      return (await (await fetch(endpoint + '/json/list')).json()).find(t => t.type === 'page');
    } catch { return null; }
  }, 'Chromium DevTools');
  ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    ws.onopen = resolve;
    ws.onerror = reject;
  });
  ws.onmessage = ({ data }) => {
    const msg = JSON.parse(data);
    if (pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) reject(new Error(msg.error.message));
      else resolve(msg.result);
    }
  };
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    pending.set(++id, { resolve, reject });
    ws.send(JSON.stringify({ id, method, params }));
  });
  const evaluate = async (expression) => {
    const result = await send('Runtime.evaluate', { expression, returnByValue: true });
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text);
    return result.result.value;
  };
  await send('Page.enable');
  await send('Page.addScriptToEvaluateOnNewDocument', { source: '(' + function () {
    const state = { urls: [], sockets: [], sidBySocket: [], sends: [], nextMode: 'hide',
      shortReady: true, blockDeletes: false, deletes: 0, abortedDeletes: 0,
      blockNextList: false, abortedLists: 0, completedLists: 0 };
    window.__terminalLifecycleFixture = state;
    const realTimeout = window.setTimeout.bind(window);
    window.setTimeout = (fn, ms, ...args) => realTimeout(fn,
      ms === 20_000 && state.shortReady ? 1_200 : ms === 4_000 && state.blockDeletes ? 160 :
      ms === 8_000 ? 420 : ms, ...args);
    const never = (signal, onAbort) => new Promise((_, reject) => {
      // No signal mimics an unanswered HTTP request against the old client.
      signal?.addEventListener('abort', () => { onAbort(); reject(signal.reason); }, { once: true });
    });
    const realFetch = window.fetch.bind(window);
    window.fetch = (input, init) => {
      const url = new URL(input, location.href);
      const method = init?.method || 'GET';
      if (method === 'DELETE' && url.pathname.includes('/api/sessions/')) {
        state.deletes++;
        if (state.blockDeletes) return never(init.signal, () => { state.abortedDeletes++; });
      }
      if (method === 'GET' && /\/api\/sessions$/.test(url.pathname)) {
        if (state.blockNextList) {
          state.blockNextList = false;
          return never(init.signal, () => { state.abortedLists++; });
        }
        return realFetch(input, init).then(res => { state.completedLists++; return res; });
      }
      return realFetch(input, init);
    };
    const RealSocket = window.WebSocket;
    window.WebSocket = class extends RealSocket {
      constructor(url, ...args) {
        super(url, ...args);
        if (!new URL(url).pathname.endsWith('/api/ws')) return;
        const number = state.urls.push(url) - 1;
        const socket = { object: this, mode: state.nextMode, frames: [] };
        state.sockets.push(socket);
        state.nextMode = 'normal';
        this.addEventListener('message', event => {
          const frame = new Uint8Array(event.data);
          if (frame[0] === 3) state.sidBySocket[number] =
            JSON.parse(new TextDecoder().decode(frame.subarray(1))).sid;
          if (socket.mode === 'normal') return;
          if (socket.mode === 'queue') socket.frames.push(event.data);
          event.stopImmediatePropagation();
        }, { capture: true });
      }
      send(frame) {
        const index = state.sockets.findIndex(s => s.object === this);
        if (index >= 0 && frame instanceof Uint8Array) state.sends.push({ index, kind: frame[0] });
        super.send(frame);
      }
    };
    state.release = number => {
      const socket = state.sockets[number];
      socket.mode = 'normal';
      for (const data of socket.frames.splice(0)) {
        socket.object.dispatchEvent(new MessageEvent('message', { data }));
      }
    };
  } + ')();' });
  await send('Page.navigate', { url: BASE.href });
  const read = expr => evaluate('window.__terminalLifecycleFixture?.' + expr);
  const app = expr => evaluate('window.__webterm__?.' + expr);
  const serverSessions = async () => {
    const res = await fetch(new URL('api/sessions', BASE));
    assert.ok(res.ok, 'loopback session list');
    return (await res.json()).data.map(session => session.id).sort();
  };
  const initial = await waitFor(() => read('sidBySocket[0]'), 'first PTY exists despite hidden READY');
  await waitFor(() => app('activeBufferText().includes("没有收到新终端的就绪确认")'), 'unconfirmed first socket status');
  assert.equal(await app('activeSession().connState'), 'offline');
  await waitFor(() => app(`tabs.find(t => t.session.sid === ${JSON.stringify(initial)})?.session.connState === "online"`),
    'session list reconnects to existing PTY');
  const initialURLs = await read('urls');
  assert.equal(initialURLs.filter(url => !new URL(url).searchParams.has('sid')).length, 1);
  assert.deepEqual(await serverSessions(), [initial]);
  // A deliberate UI selection of the discovered session restores access without re-running startup.
  await app(`tabs.find(t => t.session.sid === ${JSON.stringify(initial)}).el.click()`);
  assert.equal(await app('activeSession().sid'), initial);
  console.log('PASS: unseen first READY never launches a second PTY; the existing session stays selectable');

  await evaluate(`(() => {
    const f = window.__terminalLifecycleFixture;
    f.shortReady = false; f.nextMode = "queue";
    document.querySelector("#newtab").click();
  })()`);
  const lateIndex = initialURLs.length;
  const lateSid = await waitFor(() => read(`sidBySocket[${lateIndex}]`), 'second genuine PTY is created');
  const originalTab = await waitFor(() => app('tabs.findLast(t => !t.session.sid && t.session.connState === "connecting")?.id'),
    'original connecting tab');
  await waitFor(() => app(`tabs.some(t => t.session.sid === ${JSON.stringify(lateSid)})`), 'poll discovers the pending PTY');
  await read(`release(${lateIndex})`);
  await waitFor(() => app(`tabs.filter(t => t.session.sid === ${JSON.stringify(lateSid)}).length === 1 &&
    window.__webterm__.tabs.find(t => t.session.sid === ${JSON.stringify(lateSid)}).id === ${originalTab}`), 'late acknowledgement coalesces tabs');
  assert.deepEqual(await serverSessions(), [initial, lateSid].sort());
  console.log('PASS: a delayed READY coalesces concurrent discovery without deleting the PTY');

  const reconnectIndex = (await read('urls')).length;
  await evaluate(`(() => {
    const app = window.__webterm__;
    app.tabs.find(t => t.id === ${originalTab}).el.click();
    const f = window.__terminalLifecycleFixture;
    f.shortReady = true; f.nextMode = "hide";
    app.activeSession().ws.close();
  })()`);
  await waitFor(() => read(`sidBySocket[${reconnectIndex}]`), 'known sid first recovery is silent');
  await app('activeSession().writeInput("echo WT-STALE-INPUT\\r")');
  await waitFor(() => read(`sidBySocket[${reconnectIndex + 1}]`), 'known sid retries after READY timeout');
  await waitFor(() => app('activeSession().connState === "online"'), 'known sid is online again');
  const reconnectURLs = await read('urls');
  for (const url of reconnectURLs.slice(reconnectIndex)) assert.equal(new URL(url).searchParams.get('sid'), lateSid);
  assert.equal(await read(`sends.some(s => s.index === ${reconnectIndex} && s.kind === 1)`), false);
  assert.equal(await app('activeBufferText().includes("WT-STALE-INPUT")'), false);
  assert.deepEqual(await serverSessions(), [initial, lateSid].sort());
  console.log('PASS: a known session reconnects through a silently stalled handshake without replaying input');

  await evaluate(`(() => {
    const app = window.__webterm__;
    const f = window.__terminalLifecycleFixture;
    f.blockDeletes = true;
    app.tabs[app.activeIndex].dotEl.click();
  })()`);
  await waitFor(() => read('deletes === 1'), 'real restart button requests deletion');
  assert.equal(await app('activeSession().connState'), 'offline');
  await waitFor(() => read('abortedDeletes === 3'), 'unanswered deletion attempts are bounded');
  await waitFor(() => app('activeSession().connState === "online"'), 'failed restart restores the known session');
  assert.equal(await app('activeSession().sid'), lateSid);
  assert.deepEqual(await serverSessions(), [initial, lateSid].sort());
  await evaluate(`(() => {
    const app = window.__webterm__;
    window.__terminalLifecycleFixture.blockDeletes = false;
    app.tabs[app.activeIndex].dotEl.click();
  })()`);
  const fresh = await waitFor(() => app(`activeSession().connState === "online" &&
    window.__webterm__.activeSession().sid !== ${JSON.stringify(lateSid)} && window.__webterm__.activeSession().sid`), 'successful restart gives a new session');
  assert.deepEqual(await serverSessions(), [initial, fresh].sort());
  console.log('PASS: timed-out restart resumes the old shell, and explicit retry replaces it exactly once');

  const syncCount = await read('completedLists');
  await evaluate('window.__terminalLifecycleFixture.blockNextList = true');
  await waitFor(() => read('abortedLists === 1'), 'unanswered list request is aborted');
  await waitFor(() => read(`completedLists > ${syncCount}`), 'session sync resumes normally');
  assert.deepEqual(await serverSessions(), [initial, fresh].sort());
  console.log('PASS: an unanswered session-list request cannot wedge future sync or remove PTYs');

  // Restart and close are both user actions targeting the same session. While the first
  // request is pending, close should share it, not begin another round of DELETEs.
  const deletesBefore = await read('deletes');
  await evaluate(`(() => {
    const f = window.__terminalLifecycleFixture;
    f.blockDeletes = true;
    const app = window.__webterm__;
    const tab = app.tabs[app.activeIndex];
    tab.dotEl.click();
    tab.el.querySelector(".close").click();
    f.blockDeletes = false;
  })()`);
  await waitFor(async () => !(await serverSessions()).includes(fresh), 'close releases the old shell');
  assert.equal(await read('deletes'), deletesBefore + 2, 'one bounded request and one shared retry');
  assert.deepEqual(await serverSessions(), [initial]);
  console.log('PASS: closing during restart shares deletion and cannot launch a replacement');

  await app(`tabs.find(t => t.session.sid === ${JSON.stringify(initial)}).el.click()`);
  const command = "printf 'WT-NATURAL-%s\\n' TAIL; exit 17\r";
  await app(`activeSession().writeInput(${JSON.stringify(command)})`);
  await waitFor(() => app(`activeSession().isExited && window.__webterm__.activeBufferText().includes("WT-NATURAL-TAIL") &&
    window.__webterm__.activeBufferText().includes("退出码 17")`), 'natural exit keeps tail and status');
  const afterExitSync = await read('completedLists');
  const socketsAfterExit = (await read('urls')).length;
  await waitFor(() => read(`completedLists >= ${afterExitSync + 2}`), 'two polls after natural exit');
  assert.equal(await app('activeSession().sid'), initial);
  assert.equal(await app('activeBufferText().includes("WT-NATURAL-TAIL")'), true);
  assert.equal((await read('urls')).length, socketsAfterExit, 'exit does not open a replacement session');
  await app('tabs[window.__webterm__.activeIndex].dotEl.click()');
  const afterNaturalRestart = await waitFor(() => app(`activeSession().connState === "online" &&
    window.__webterm__.activeSession().sid !== ${JSON.stringify(initial)} && window.__webterm__.activeSession().sid`),
  'explicitly restart a normally exited tab');
  assert.deepEqual(await serverSessions(), [afterNaturalRestart]);
  console.log('PASS: natural exit preserves the final screen across polling and only restarts when requested');

} finally {
  ws?.close();
  if (chrome.pid && chrome.exitCode === null && chrome.signalCode === null) {
    const exited = once(chrome, 'exit');
    chrome.kill('SIGKILL');
    await exited;
  }
  await rm(profile, { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
}
