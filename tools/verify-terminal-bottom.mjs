#!/usr/bin/env node
// Measure the rendered terminal and nearby controls in production Chromium builds.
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
const profile = await mkdtemp(join(tmpdir(), 'wt-bottom-layout-'));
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
    const result = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text);
    return result.result.value;
  };

  await send('Page.enable');
  await send('Runtime.enable');
  await send('Page.navigate', { url: BASE.href });
  await waitFor(() => evaluate('Boolean(window.__webterm__?.activeSession()?.term)'), 'terminal mounted');

  const hasAI = await evaluate('Boolean(document.getElementById("ai-dock"))');
  if (process.argv[3]) assert.equal(hasAI, process.argv[3] === 'ai', 'unexpected variant');
  const probes = [[1366, 768, 1], [1366, 768, 1.25], [780, 450, 1.25], [390, 740, 2], [360, 450, 1.25]];
  let checked = 0;
  const issues = [];
  for (const [width, height, dpr] of probes) {
    await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: dpr, mobile: width < 480 });
    for (const font of [14, 28]) {
      await evaluate('window.__webterm__.setFontSize(' + font + ')');
      await sleep(160);
      let originalSize;
      for (const open of hasAI ? [false, true] : [false]) {
        await evaluate('if (window.__webterm__.aiVisible !== ' + open + ') window.__webterm__.toggleDock()');
        await sleep(250);
        const r = await evaluate('(' + async function () {
          const term = window.__webterm__.activeSession().term;
          const marker = 'LAST ROW';
          // Draw a real final-row prompt in this browser only; don't send anything to the PTY.
          await new Promise(resolve => term.write(
            '\x1b[?1049h\x1b[2J\x1b[' + term.rows + ';' + Math.max(1, term.cols - marker.length) + 'H' + marker,
            resolve));
          const painted = !!term.buffer.active.getLine(term.rows - 1)?.translateToString(true).includes(marker);
          const screen = document.querySelector('.pane.active .xterm-screen').getBoundingClientRect();
          const viewport = document.querySelector('.pane.active .xterm').getBoundingClientRect();
          const status = document.querySelector('.statusbar').getBoundingClientRect();
          const top = screen.bottom - screen.height / term.rows;
          const hint = document.getElementById('clipboard-hint');
          hint.textContent = 'Clipboard fixture';
          hint.hidden = false;
          const obscured = ['ai-launcher', 'ai-dock', 'clipboard-hint'].filter(id => {
            const el = document.getElementById(id);
            if (!el || el.hidden) return false;
            const rect = el.getBoundingClientRect();
            return rect.bottom > top + .1 && rect.top < screen.bottom - .1 &&
              rect.right > screen.left + .1 && rect.left < screen.right - .1;
          });
          hint.hidden = true;
          await new Promise(resolve => term.write('\x1b[?1049l', resolve));
          return { painted, size: term.cols + 'x' + term.rows, rows: term.rows,
            bottom: screen.bottom, top, viewportBottom: viewport.bottom, footerTop: status.top, obscured };
        } + ')()');
        originalSize ??= r.size;
        checked++;
        if (!r.painted || r.rows <= 1 || r.bottom > r.viewportBottom + 1 || r.bottom > r.footerTop + 1 ||
          r.obscured.length || r.size !== originalSize) {
          issues.push({ width, height, dpr, font, open, ...r });
        }
      }
    }
  }
  assert.equal(issues.length, 0, 'clipped last row or changed terminal size:\n' + JSON.stringify(issues, null, 2));
  console.log('PASS: last terminal row visible in ' + checked + ' layouts (' + (hasAI ? 'AI' : 'plain') + ')');
} finally {
  ws?.close();
  if (chrome.pid && chrome.exitCode === null && chrome.signalCode === null) {
    const exited = once(chrome, 'exit');
    chrome.kill('SIGKILL'); await exited;
  }
  await rm(profile, { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
}
