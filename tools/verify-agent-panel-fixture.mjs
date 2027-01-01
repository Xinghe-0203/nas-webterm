// Isolated regression for the actual browser controls, without model/PTY/network.
// npm ci in web, then CHROME_BIN=chromium node tools/verify-agent-panel-fixture.mjs
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';

const require = createRequire(import.meta.url);
const esbuild = require('../web/node_modules/esbuild');
const root = fileURLToPath(new URL('../', import.meta.url));
const lab = await mkdtemp(join(tmpdir(), 'nas-agent-ui-'));
const STARTUP_MS = 30_000;
const FIXTURE_MS = 20_000;
const CDP_MS = 5_000;

let child, stopped, ws;
let stderr = '', spawnError, port = 0, browser, target, state, lastProbe, phase = 'prepare fixture';
const messages = new Map();
let seq = 0;

function timeout(promise, ms, description) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(description)), ms); }),
  ]).finally(() => clearTimeout(timer));
}

function checkBrowser() {
  if (spawnError) throw spawnError;
  if (child.exitCode !== null || child.signalCode !== null) {
    throw new Error(`Chromium exited (code=${child.exitCode}, signal=${child.signalCode})`);
  }
}

async function cdp(method, params = {}) {
  checkBrowser();
  const id = ++seq;
  const pending = new Promise((resolve, reject) => messages.set(id, { resolve, reject }));
  try {
    ws.send(JSON.stringify({ id, method, params }));
    return await timeout(pending, CDP_MS, `CDP ${method} timed out`);
  } finally {
    messages.delete(id);
  }
}

try {
  const profile = join(lab, 'profile');
  await mkdir(profile);
  esbuild.buildSync({
    entryPoints: [resolve(root, 'web/tests/agent-panel.browser.ts')],
    bundle: true,
    loader: { '.css': 'empty', '.html': 'text' },
    outfile: join(lab, 'panel.js'),
  });
  const page = join(lab, 'index.html');
  const fixtureUrl = pathToFileURL(page).href;
  await writeFile(page, '<!doctype html><body><script src="./panel.js"></script></body>');

  // The startup tab may be delayed, replaced by a first-run page, or not
  // included in initial target discovery. Start blank, then explicitly create
  // and navigate a test target via DevTools once the browser endpoint is ready.
  phase = 'start Chromium and wait for DevTools';
  child = spawn(process.env.CHROME_BIN || 'chromium', [
    '--headless', '--disable-gpu', '--disable-dev-shm-usage', '--disable-background-networking', '--disable-extensions',
    '--no-first-run', '--no-default-browser-check', '--no-sandbox',
    '--remote-debugging-address=127.0.0.1', '--remote-debugging-port=0',
    '--user-data-dir=' + profile, 'about:blank',
  ], { stdio: ['ignore', 'ignore', 'pipe'] });
  child.stderr.on('data', x => { stderr = (stderr + x).slice(-4000); });
  stopped = new Promise(resolve => {
    child.once('error', err => { spawnError = err; resolve(); });
    child.once('exit', resolve);
  });

  const endpoint = () => 'http://127.0.0.1:' + port;
  const deadline = Date.now() + STARTUP_MS;
  while (Date.now() < deadline && !target) {
    checkBrowser();
    if (!port) {
      port = await readFile(join(profile, 'DevToolsActivePort'), 'utf8')
        .then(x => Number(x.split('\n')[0])).catch(err => { lastProbe = String(err); return 0; });
    }
    if (port) {
      try {
        const version = await fetch(endpoint() + '/json/version', { signal: AbortSignal.timeout(1500) });
        if (version.ok) browser = await version.json();
        lastProbe = `/json/version: HTTP ${version.status}`;
        if (browser?.webSocketDebuggerUrl) {
          phase = 'create a fresh browser target';
          const fresh = await fetch(endpoint() + '/json/new?about:blank', {
            method: 'PUT', signal: AbortSignal.timeout(3000),
          });
          lastProbe = `/json/new: HTTP ${fresh.status}`;
          if (fresh.ok) {
            const created = await fresh.json();
            if (created.type === 'page' && created.webSocketDebuggerUrl) target = created;
          }
        }
      } catch (err) {
        lastProbe = String(err);
        // Busy CI workers may delay the listening endpoint or first tab.
        // Each request and the overall startup phase are bounded.
      }
    }
    if (!target) await sleep(100);
  }
  assert.ok(target, 'Chromium did not create a usable CDP target');

  phase = 'connect to the fresh CDP target';
  ws = new WebSocket(target.webSocketDebuggerUrl);
  await timeout(new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve, { once: true });
    ws.addEventListener('error', () => reject(new Error('CDP WebSocket connection failed')), { once: true });
  }), CDP_MS, 'CDP WebSocket handshake timed out');

  ws.onmessage = e => {
    const data = JSON.parse(e.data);
    const cb = messages.get(data.id);
    if (!cb) return;
    messages.delete(data.id);
    if (data.error) cb.reject(new Error(data.error.message || 'CDP error'));
    else cb.resolve(data.result);
  };
  ws.onclose = () => {
    for (const cb of messages.values()) cb.reject(new Error('CDP WebSocket closed'));
    messages.clear();
  };

  phase = 'navigate the fresh target to the fixture';
  await cdp('Page.enable');
  const nav = await cdp('Page.navigate', { url: fixtureUrl });
  assert.ok(!nav.errorText, `navigation failed: ${nav.errorText}`);

  phase = 'wait for fixture assertions';
  let result;
  const fixtureDeadline = Date.now() + FIXTURE_MS;
  while (Date.now() < fixtureDeadline) {
    // Inspect the URL as well as the unique result marker; never read a result
    // from the startup target or trust mere document/connection readiness.
    try {
      const evaluation = await cdp('Runtime.evaluate', {
        expression: '({ url: location.href, ready: document.readyState, result: document.body?.dataset.result })',
        returnByValue: true,
      });
      state = evaluation.result?.value ?? state;
      if (state?.url === fixtureUrl && state.result) {
        result = state.result;
        break;
      }
    } catch (err) {
      // During navigation Chrome can destroy the old execution context.
      if (!/execution context|context with specified id|navigat/i.test(String(err))) throw err;
    }
    await sleep(100);
  }
  assert.equal(result, 'PASS');
  console.log('PASS Chromium: approval, execution receipt, late ACK, result, inert DSML fallback; OpenAI/Anthropic settings; streaming header stability; paged history without remounting a live turn; one-click server-bound approval, cancelled/expired grants, read-only revocation and audit metadata; scoped history confirmation and late clear ACK');
} catch (err) {
  console.error(`Browser fixture failed during ${phase}: port=${port || 'not assigned'}, browser=${browser?.Browser || 'not ready'}, target=${target?.id || 'not created'}`);
  if (lastProbe) console.error('Last startup probe:', lastProbe);
  if (state) console.error('Last document state:', JSON.stringify(state));
  if (stderr.trim()) console.error('Chromium stderr (tail):', stderr.trim());
  throw err;
} finally {
  ws?.close();
  if (child && child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  if (stopped) await stopped;
  await rm(lab, { recursive: true, force: true, maxRetries: 4, retryDelay: 75 });
}
