#!/usr/bin/env node
// Real Rust + Chromium; suspend deliveries to exactly one open browser WebSocket
// without firing close/error, then prove that the original shell survives.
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
const profile = await mkdtemp(join(tmpdir(), 'wt-heartbeat-'));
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
    const state = { urls: [], pulse: [], intervals: [], block: false, closed: 0, reportKinds: [] };
    window.__heartbeatFixture = state;
    const RealSocket = window.WebSocket;
    window.WebSocket = class extends RealSocket {
      constructor(url, ...args) {
        super(url, ...args);
        if (!new URL(url).pathname.endsWith('/api/ws')) return;
        const number = state.urls.push(url) - 1;
        this.addEventListener('close', () => { state.closed++; });
        this.addEventListener('message', (event) => {
          if (number === 0 && state.block) {
            event.stopImmediatePropagation();
            return;
          }
          const frame = new Uint8Array(event.data);
          if (frame[0] === 5 && frame.length === 1) {
            state.pulse[number] = (state.pulse[number] || 0) + 1;
          }
          if (frame[0] === 3) {
            const ready = JSON.parse(new TextDecoder().decode(frame.subarray(1)));
            state.intervals[number] = ready.heartbeatMs;
            if (number === 0 && Number.isFinite(ready.heartbeatMs)) {
              // Accelerate the first browser watchdog only; every server frame
              // remains genuine, and the next connection uses the full interval.
              ready.heartbeatMs = 1_000;
              const replacement = new Uint8Array([3, ...new TextEncoder().encode(JSON.stringify(ready))]);
              Object.defineProperty(event, 'data', { value: replacement.buffer });
            }
          }
        }, { capture: true });
      }

      send(data) {
        if (data instanceof Uint8Array && data.length === 7 &&
            String.fromCharCode(...data.subarray(1)) === '\x1b[1;2R') {
          state.reportKinds.push(data[0]);
        }
        super.send(data);
      }
    };
  } + ')();' });
  await send('Page.navigate', { url: BASE.href });
  const read = (prop) => evaluate('window.__heartbeatFixture?.' + prop);
  const active = (expr) => evaluate('window.__webterm__?.activeSession()?.' + expr);
  const sid = await waitFor(() => active('sid'), 'initial shell session');
  const sessionIds = async () => {
    const res = await fetch(new URL('api/sessions', BASE));
    assert.ok(res.ok, 'fixture session list is available');
    return (await res.json()).data.map(s => s.id).sort();
  };
  const originalSessions = await sessionIds();
  assert.ok(originalSessions.includes(sid));
  await waitFor(() => read('pulse[0]'), 'real initial heartbeat');
  assert.equal(await read('intervals[0]'), 20_000);
  const before = "printf 'WT-HB-BE%s\\n' FORE";
  await evaluate('window.__webterm__.activeSession().writeInput(' + JSON.stringify(before + '\r') + ')');
  await waitFor(() => active('bufferText().includes("WT-HB-BEFORE")'), 'command before fault');
  await evaluate('window.__heartbeatFixture.block = true');
  await sleep(1_500);
  assert.equal(await read('closed'), 0, 'the original socket was never closed by the fixture');
  assert.equal(await active('connState'), 'online');
  await waitFor(async () => (await read('urls.length')) === 2, 'watchdog reconnect', 15_000);
  await waitFor(() => read('pulse[1]'), 'heartbeat after reconnect');
  assert.equal(await active('sid'), sid);
  assert.equal(new URL(await read('urls[1]')).searchParams.get('sid'), sid);
  const after = "printf 'WT-HB-AF%s\\n' TER";
  await evaluate('window.__webterm__.activeSession().writeInput(' + JSON.stringify(after + '\r') + ')');
  await waitFor(() => active('bufferText().includes("WT-HB-AFTER")'), 'command after recovery');
  const buffer = await active('bufferText()');
  assert.equal(buffer.split('WT-HB-BEFORE').length - 1, 1, 'the screen replays output once');
  assert.equal(buffer.split('WT-HB-AFTER').length - 1, 1, 'the new command reaches the original shell once');
  assert.deepEqual(await sessionIds(), originalSessions, 'reconnect does not create another shell');
  console.log('PASS: a still-open but silent WebSocket recovered into the original shell and replayed exactly once');
  await waitFor(async () => (await read('pulse[1]')) >= 2, 'recurring heartbeat on idle connection', 25_000);
  assert.equal(await read('urls.length'), 2);
  assert.equal(await active('connState'), 'online');
  assert.equal(await active('sid'), sid);
  console.log('PASS: the idle shell still receives recurring heartbeats without unnecessary reconnects');
  // xterm emits identical bytes for a cursor-position report and Shift+F3.
  // Deliver each through its own route to a real foreground process.
  const keyProbe = String.raw`
const input = process.stdin;
input.setRawMode(true);
function read() {
  return new Promise(resolve => {
    let bytes = Buffer.alloc(0);
    const done = () => {
      clearTimeout(timer);
      input.off('data', chunk);
      resolve(bytes.toString('hex'));
    };
    const chunk = data => {
      bytes = Buffer.concat([bytes, data]);
      if (bytes.length >= 6) done();
    };
    const timer = setTimeout(done, 4_000);
    input.on('data', chunk);
    input.resume();
  });
}
(async () => {
  const position = read();
  process.stdout.write('\x1b[1;2H\x1b[6n');
  const report = await position;
  const pressed = read();
  process.stdout.write('\r\nWT-F3-KEY-READY\r\n');
  const key = await pressed;
  input.setRawMode(false);
  input.pause();
  console.log('WT-DSR=' + report + ' WT-F3=' + key);
})();
`;
  const quote = value => "'" + value.replaceAll("'", "'\"'\"'") + "'";
  const probe = `${quote(process.execPath)} -e "$(printf %s '${Buffer.from(keyProbe).toString('base64')}' | base64 -d)"`;
  await evaluate('window.__webterm__.activeSession().writeInput(' + JSON.stringify(probe + '\r') + ')');
  await waitFor(() => active('bufferText().includes("WT-F3-KEY-READY")'), 'foreground key reader');
  await evaluate('window.__webterm__.focusActive()');
  const f3 = { key: 'F3', code: 'F3', windowsVirtualKeyCode: 114, modifiers: 8 };
  await send('Input.dispatchKeyEvent', { ...f3, type: 'keyDown' });
  await send('Input.dispatchKeyEvent', { ...f3, type: 'keyUp' });
  await waitFor(() => active('bufferText().includes("WT-DSR=")'), 'query and key bytes from foreground');
  const keyResult = await active('bufferText()');
  assert.match(keyResult.split('\n').find(line => line.includes('WT-DSR=')) || '', /WT-DSR=1b5b313b3252 WT-F3=1b5b313b3252/);
  assert.deepEqual(await read('reportKinds'), [5, 1], 'only the automatic DSR uses the response frame');
  console.log('PASS: identical cursor report and Shift+F3 bytes took different paths to the foreground process');

} finally {
  ws?.close();
  if (chrome.pid && chrome.exitCode === null && chrome.signalCode === null) {
    const exited = once(chrome, 'exit');
    chrome.kill('SIGKILL');
    await exited;
  }
  await rm(profile, { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
}
