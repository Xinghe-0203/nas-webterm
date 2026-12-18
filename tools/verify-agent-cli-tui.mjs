#!/usr/bin/env node
// Real interactive Agent CLI tests; the only model is a loopback, text-only fixture.
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { constants } from 'node:fs';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';

const abs = (env, fallback) => path.resolve(process.env[env] || fallback);
const bin = abs('WT_BIN', 'rust/target/debug/nas-webterm');
const ui = abs('WT_UI', 'app/ui');
const pi = abs('PI_CLI', './pi');
const openCode = abs('OPENCODE_CLI', './opencode');
const screenshots = process.env.TUI_SCREENSHOTS && path.resolve(process.env.TUI_SCREENSHOTS);
if (process.geteuid?.() === 0) throw new Error('Run the CLI fixture without root to isolate the PTY HOME');
const host = '127.0.0.1';
const prefix = '/app/nas-webterm';
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

for (const executable of [bin, pi, openCode]) await access(executable, constants.X_OK);
await access(path.join(ui, 'index.html'));
if (screenshots) await mkdir(screenshots, { recursive: true });

const lab = await mkdtemp(path.join(os.tmpdir(), 'webterm-agent-tui-'));
const home = path.join(lab, 'home');
const fixtureEnv = {
  HOME: home,
  PATH: `${path.dirname(process.execPath)}:/usr/bin:/bin`,
  XDG_CONFIG_HOME: path.join(home, '.config'),
  XDG_CACHE_HOME: path.join(home, '.cache'),
  XDG_DATA_HOME: path.join(home, '.data'),
  XDG_STATE_HOME: path.join(home, '.state'),
  LANG: 'C.UTF-8',
  LC_ALL: 'C.UTF-8',
  TMPDIR: lab,
  OPENCODE_DISABLE_AUTOUPDATE: 'true',
  OPENCODE_DISABLE_MODELS_FETCH: 'true',
  OPENCODE_DISABLE_DEFAULT_PLUGINS: 'true',
  OPENCODE_DISABLE_PROJECT_CONFIG: 'true',
  OPENCODE_DISABLE_EXTERNAL_SKILLS: 'true',
  OPENCODE_DISABLE_FFF: 'true',
  OPENCODE_DISABLE_LSP_DOWNLOAD: 'true',
  PI_OFFLINE: '1',
};

async function waiting(label, fn, timeout = 20_000) {
  const end = Date.now() + timeout;
  let cause;
  do {
    try {
      const result = await fn();
      if (result) return result;
    } catch (error) {
      cause = error;
    }
    await sleep(120);
  } while (Date.now() < end);
  throw new Error(label, { cause });
}

async function listen(server) {
  server.listen(0, host);
  await once(server, 'listening');
  return server.address().port;
}

function json(file, value) {
  return writeFile(file, JSON.stringify(value, null, 2));
}

const requestLog = [];
const probe = 'WEBTERM-INPUT';
const marker = "WEBTERM-REPLY-BEGIN";
const firstRow = /回归行 01：/;
const finish = 'WEBTERM-REPLY-END';
const cjk = '中文终端排版';
const reply = [
  `${marker}\n\n`, `**${cjk}** ✔\n\n`,
  ...Array.from({ length: 38 }, (_, i) => `- 回归行 ${String(i + 1).padStart(2, '0')}：abcdefghijklmnopqrstuvwxyz\n`),
  `\n${cjk} ${finish}\n`,
];
const mock = createServer(async (req, res) => {
  if (req.method !== 'POST' || req.url !== '/v1/chat/completions') {
    res.writeHead(404).end();
    return;
  }
  try {
    let raw = '';
    for await (const chunk of req) {
      raw += chunk;
      if (raw.length > 1024 * 1024) throw new Error('fixture body exceeds 1 MiB');
    }
    const { messages, model, stream } = JSON.parse(raw);
    const expected = JSON.stringify(messages?.filter(m => m.role === 'user') ?? []).includes(probe);
    requestLog.push({ model, expected, stream });
    const common = { id: 'chatcmpl-webterm-fixture', created: 0, model };
    const usage = { prompt_tokens: 10, completion_tokens: 20, total_tokens: 30 };
    if (!stream) {
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({
        ...common, object: 'chat.completion', usage,
        choices: [{ index: 0, message: { role: 'assistant', content: expected ? reply.join('') : 'Fixture title' }, finish_reason: 'stop' }],
      }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
    const event = (delta, reason = null) =>
      res.write(`data: ${JSON.stringify({
        ...common, object: 'chat.completion.chunk',
        choices: [{ index: 0, delta, finish_reason: reason }],
        ...(reason ? { usage } : {}),
      })}\n\n`);
    event({ role: 'assistant', content: '' });
    for (const part of expected ? reply : ['Fixture title']) {
      if (res.destroyed) return;
      event({ content: part });
      await sleep(100);
    }
    if (res.destroyed) return;
    event({}, 'stop');
    res.end('data: [DONE]\n\n');
  } catch {
    res.writeHead(400).end();
  }
});

class CDP {
  constructor(ws) {
    this.ws = ws;
    this.next = 0;
    this.calls = new Map();
    this.exceptions = [];
    ws.addEventListener('message', ({ data }) => {
      const result = JSON.parse(data);
      if (result.method === 'Runtime.exceptionThrown') this.exceptions.push(result.params.exceptionDetails);
      const pending = this.calls.get(result.id);
      if (!pending) return;
      this.calls.delete(result.id);
      clearTimeout(pending.timer);
      if (result.error) pending.reject(new Error(result.error.message));
      else pending.resolve(result.result);
    });
    ws.addEventListener('close', () => {
      for (const { reject, timer } of this.calls.values()) {
        clearTimeout(timer);
        reject(new Error('CDP connection closed'));
      }
      this.calls.clear();
    });
  }

  send(method, params = {}) {
    return new Promise((resolve, reject) => {
      const id = ++this.next;
      const timer = setTimeout(() => {
        this.calls.delete(id);
        reject(new Error(`CDP timed out: ${method}`));
      }, 5000);
      this.calls.set(id, { resolve, reject, timer });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async eval(expression) {
    const result = await this.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text);
    return result.result?.value;
  }
}

let app, chrome;
const checks = [];
function check(name, ok, detail = '') {
  checks.push(Boolean(ok));
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? `: ${detail}` : ''}`);
}

async function stop(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null || !child.pid) return;
  const exited = once(child, 'exit');
  child.kill('SIGTERM');
  await Promise.race([exited, sleep(1500)]);
  if (child.exitCode === null && child.signalCode === null) {
    child.kill('SIGKILL');
    await Promise.race([exited, sleep(1000)]);
  }
}

const quote = value => `'${value.replaceAll("'", "'\\''")}'`;
const shellLine = (...args) => args.map(quote).join(' ');
async function writeLauncher(name, command) {
  const script = path.join(lab, name);
  await writeFile(script, `#!/bin/bash\ncd -- ${quote(lab)} || exit 1\nexport PATH=${quote(fixtureEnv.PATH)}\nexec ${command}\n`, { mode: 0o700 });
  return script;
}

try {
  await mkdir(path.join(home, '.pi', 'agent'), { recursive: true });
  await mkdir(fixtureEnv.XDG_CONFIG_HOME, { recursive: true });
  await writeFile(path.join(home, '.bashrc'), "PS1='FIXTURE-SHELL> '\n");
  const fixturePort = await listen(mock);
  const mockURL = `http://${host}:${fixturePort}/v1`;
  await json(path.join(home, '.pi', 'agent', 'models.json'), {
    providers: {
      fixture: { baseUrl: mockURL, api: 'openai-completions', apiKey: 'fixture-only',
        models: [{ id: 'local-pi', name: 'Local Pi Fixture', reasoning: false, input: ['text'], contextWindow: 12000, maxTokens: 2000 }] },
    },
  });
  await json(path.join(home, '.pi', 'agent', 'settings.json'), { lastChangelogVersion: '999.0.0' });

  const openCodeConfig = path.join(fixtureEnv.XDG_CONFIG_HOME, 'opencode-fixture.json');
  await json(openCodeConfig, {
    model: 'fixture/local-opencode',
    small_model: 'fixture/local-opencode',
    autoupdate: false,
    enabled_providers: ['fixture'],
    share: 'disabled',
    permission: { '*': 'deny' },
    lsp: false,
    formatter: false,
    provider: {
      fixture: { npm: '@ai-sdk/openai-compatible', name: 'Local OpenCode Fixture',
        options: { baseURL: mockURL, apiKey: 'fixture-only' },
        models: { 'local-opencode': { name: 'Local OpenCode Fixture', tool_call: false, limit: { context: 12000, output: 2000 } } } },
    },
  });
  fixtureEnv.OPENCODE_CONFIG = openCodeConfig;
  const piFlags = ['--offline', '--no-tools', '--no-session', '--no-extensions', '--no-context-files',
    '--no-mcp', '--no-skills', '--no-prompt-templates', '--no-approve'];
  const piVersion = spawnSync(process.execPath, [pi, '--version'], { cwd: lab, env: fixtureEnv, encoding: 'utf8' }).stdout?.trim();
  const openCodeVersion = spawnSync(openCode, ['--version'], { cwd: lab, env: fixtureEnv, encoding: 'utf8' }).stdout?.trim();
  if (!/^[0-9]+\./.test(piVersion) || !/^[0-9]+\./.test(openCodeVersion)) {
    throw new Error('PI_CLI and OPENCODE_CLI must point to runnable, real CLI executables');
  }
  console.log(`Real CLIs: Pi ${piVersion}, OpenCode ${openCodeVersion}`);
  const programs = [
    { name: 'pi', command: await writeLauncher('pi-fixture', shellLine(process.execPath, pi, ...piFlags, '--provider', 'fixture', '--model', 'local-pi')),
      model: 'local-pi', ready: /local-pi|Local Pi Fixture/i, quit: '/quit' },
    { name: 'opencode', command: await writeLauncher('opencode-fixture', shellLine(openCode, '--pure', '--model', 'fixture/local-opencode')),
      model: 'local-opencode', ready: /Local OpenCode Fixture|Ask anything/i, quit: '/exit' },
  ];

  const allocator = createServer();
  const appPort = await listen(allocator);
  await new Promise((resolve, reject) => allocator.close(error => error ? reject(error) : resolve()));
  const base = `http://${host}:${appPort}${prefix}`;
  app = spawn(bin, ['--host', host, '--port', String(appPort), '--cwd', lab, '--shell', '/bin/bash',
    '--ui-dir', ui, '--gateway-prefix', prefix, '--app-name', `wt-agent-tui-${process.pid}`, '--require-admin', 'false'],
  { cwd: lab, env: fixtureEnv, stdio: ['ignore', 'pipe', 'pipe'] });
  let appLog = '';
  app.on('error', error => { appLog += error.message; });
  for (const pipe of [app.stdout, app.stderr]) pipe.on('data', b => { appLog = (appLog + b).slice(-4000); });
  await waiting('nas-webterm failed to load', async () => (await fetch(`${base}/api/healthz`)).ok)
    .catch(error => { console.error(appLog); throw error; });

  const profile = path.join(lab, 'chromium');
  chrome = spawn(process.env.CHROME_BIN || 'chromium', [
    '--headless=new', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage', '--disable-background-networking',
    '--no-first-run', '--no-default-browser-check', '--no-proxy-server', '--remote-debugging-port=0',
    `--user-data-dir=${profile}`, '--window-size=1360,860', 'about:blank',
  ], { cwd: lab, stdio: ['ignore', 'ignore', 'pipe'] });
  let chromeLog = '';
  chrome.on('error', error => { chromeLog += error.message; });
  chrome.stderr.on('data', b => { chromeLog = (chromeLog + b).slice(-4000); });
  const cdpPort = await waiting('Chromium did not start', async () => Number((await readFile(path.join(profile, 'DevToolsActivePort'), 'utf8')).split('\n')[0]))
    .catch(error => { console.error(chromeLog); throw error; });
  const debug = `http://${host}:${cdpPort}`;
  const version = await (await fetch(`${debug}/json/version`)).json();
  console.log(version.Browser);

  async function page() {
    const res = await fetch(`${debug}/json/new?${encodeURIComponent(base + '/')}`, { method: 'PUT' });
    if (!res.ok) throw new Error(`Chromium new target: ${res.status}`);
    const target = await res.json();
    const ws = new WebSocket(target.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => {
      AbortSignal.timeout(5000).addEventListener('abort', () => reject(new Error('CDP connection timeout')), { once: true });
      ws.addEventListener('open', resolve, { once: true });
      ws.addEventListener('error', () => reject(new Error('CDP WebSocket failed')), { once: true });
    });
    const cdp = new CDP(ws);
    await cdp.send('Runtime.enable');
    await cdp.send('Page.enable');
    await waiting('webterm did not create a session', () => cdp.eval('window.__webterm__?.activeSid || null'));
    return { id: target.id, cdp, close: async () => { ws.close(); await fetch(`${debug}/json/close/${target.id}`); } };
  }

  const screen = ({ cdp }) => cdp.eval('window.__webterm__?.activeBufferText() || ""');
  const sid = ({ cdp }) => cdp.eval('window.__webterm__?.activeSid || null');
  async function shows(page, match, name, timeout) {
    try {
      return await waiting(name, async () => {
        const output = await screen(page);
        return match.test(output) ? output : null;
      }, timeout);
    } catch (error) {
      console.error(JSON.stringify((await screen(page)).slice(-2500)));
      for (const exception of page.cdp.exceptions) console.error(exception.exception?.description || exception.text);
      throw error;
    }
  }
  async function key({ cdp }, key, code, vk, text, modifiers = 0) {
    await cdp.send('Input.dispatchKeyEvent', {
      type: text ? 'keyDown' : 'rawKeyDown', key, code, windowsVirtualKeyCode: vk, modifiers,
      ...(text ? { text } : {}),
    });
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key, code, windowsVirtualKeyCode: vk, modifiers });
  }
  async function type(page, text, enter = true) {
    await page.cdp.eval('window.__webterm__.focusActive()');
    await page.cdp.send('Input.insertText', { text });
    if (enter) await key(page, 'Enter', 'Enter', 13, '\r');
  }
  async function scrollTo(page, deltaY, expected, label) {
    const point = await page.cdp.eval(`(() => {
      const screen = [...document.querySelectorAll('.xterm-screen')].find(el => el.getClientRects().length);
      const rect = screen.getBoundingClientRect();
      return { x: Math.floor(rect.left + rect.width / 3), y: Math.floor(rect.top + rect.height / 3) };
    })()`);
    for (let i = 0; i < 32; i += 1) {
      await page.cdp.send('Input.dispatchMouseEvent', { type: 'mouseWheel', ...point, deltaX: 0, deltaY });
      await sleep(75);
      const text = await screen(page);
      if (expected.test(text)) return;
    }
    throw new Error(label);
  }

  async function snapshot(page, name) {
    if (!screenshots) return;
    const { data } = await page.cdp.send('Page.captureScreenshot', { format: 'png' });
    await writeFile(path.join(screenshots, `${name}.png`), Buffer.from(data, 'base64'));
  }

  for (const run of programs) {
    let tab;
    let session;
    let secondarySession;
    try {
      tab = await page();
      await shows(tab, /FIXTURE-SHELL>\s*$/, `${run.name} shell missing`);
      session = await sid(tab);
      await type(tab, shellLine(run.command) + '; printf "\\nCLI-EXIT=%d\\n" "$?"');
      await shows(tab, run.ready, `${run.name} welcome screen never drew`, 18_000);
      check(`${run.name} interactive interface rendered`, true);
      await type(tab, `${probe}-${run.name} 中英混排`, false);
      await shows(tab, new RegExp(`${probe}-${run.name} 中英混排`), `${run.name} typed text not rendered`);
      check(`${run.name} CDP keyboard/paste and UTF-8 input`, true);

      await key(tab, 'Enter', 'Enter', 13, '\r');
      await waiting(`${run.name} never called the local mock`, () => requestLog.find(r => r.model === run.model && r.expected && r.stream), 40_000);
      await tab.cdp.eval('document.querySelector("#newtab").click()');
      secondarySession = await waiting(`${run.name} secondary shell did not open`, async () => {
        const active = await sid(tab);
        return active && active !== session && /FIXTURE-SHELL>/.test(await screen(tab)) ? active : null;
      });
      await shows(tab, /FIXTURE-SHELL>/, `${run.name} new tab could not be used during streaming`);
      await tab.cdp.eval(`document.querySelector('[role="tab"][aria-selected="false"]').click()`);
      await waiting(`${run.name} original tab not activated`, async () => (await sid(tab)) === session);
      await shows(tab, new RegExp(`${cjk} ${finish}`), `${run.name} local streamed reply not rendered`, 30_000);
      check(`${run.name} switch tab during stream and render long UTF-8 reply`, true);
      await fetch(`${base}/api/sessions/${encodeURIComponent(secondarySession)}`, { method: 'DELETE' });
      secondarySession = null;
      await snapshot(tab, `${run.name}-wide`);
      const alt = await tab.cdp.eval('window.__webterm__.activeSession().term.buffer.active.type');
      if (alt !== 'alternate' || firstRow.test(await screen(tab))) {
        throw new Error(`${run.name} long reply was not displayed on a scrollable alternate screen`);
      }
      await scrollTo(tab, -140, firstRow, `${run.name} mouse wheel did not reach reply start`);
      await scrollTo(tab, 140, new RegExp(finish), `${run.name} mouse wheel did not return to reply end`);
      check(`${run.name} mouse wheel traverses its own fullscreen transcript`, true);

      // Hold the same PTY while the browser's physical viewport changes width.
      const wideCols = await tab.cdp.eval('window.__webterm__.activeSession().size.cols');
      await tab.cdp.send('Emulation.setDeviceMetricsOverride', { width: 900, height: 720, deviceScaleFactor: 1, mobile: false });
      await waiting(`${run.name} terminal columns did not shrink`, async () =>
        (await tab.cdp.eval('window.__webterm__.activeSession().size.cols')) < wideCols);
      const narrow = await shows(tab, /WEBTERM-REPLY-END/, `${run.name} reply missing after resize`);
      check(`${run.name} narrow viewport, no UTF-8 replacement glyph`, !narrow.includes('\uFFFD'));
      await snapshot(tab, `${run.name}-narrow`);
      const old = tab;
      await old.close();
      await sleep(550);
      tab = await page();
      check(`${run.name} reopen reuses existing PTY`, (await sid(tab)) === session);
      const replay = await shows(tab, /WEBTERM-REPLY-END/, `${run.name} reply missing after reconnect`);
      check(`${run.name} restored screen, no stray escape bytes`, !/[\u001b\uFFFD]/.test(replay));
      await snapshot(tab, `${run.name}-reopened`);

      await type(tab, run.quit);
      await shows(tab, /(?:^|\n)CLI-EXIT=0\s*(?:\n|$)/, `${run.name} did not exit cleanly`);
      check(`${run.name} keyboard still works after reopen and shell restored`, true);
      await type(tab, 'printf "%s-%s\\n" SLEEP START; sleep 25');
      await shows(tab, /(?:^|\n)SLEEP-START(?:\n|$)/, `${run.name} shell did not start sleep`, 4000);
      await key(tab, 'c', 'KeyC', 67, undefined, 2);
      await shows(tab, /FIXTURE-SHELL>\s*$/, `${run.name} shell Ctrl+C did not interrupt sleep`, 4000);
      check(`${run.name} shell Ctrl+C after TUI exit`, true);
      check(`${run.name} no browser JavaScript exceptions`, old.cdp.exceptions.length + tab.cdp.exceptions.length === 0);
    } catch (error) {
      check(`${run.name} test stopped`, false, error.message);
    } finally {
      await tab?.close().catch(() => {});
      for (const active of [secondarySession, session].filter(Boolean)) {
        await fetch(`${base}/api/sessions/${encodeURIComponent(active)}`, { method: 'DELETE' }).catch(() => {});
      }
    }
  }
  check('both programs used only the fixture model IDs', requestLog.length >= 2 &&
    requestLog.every(r => programs.some(run => run.model === r.model)));
  console.log(`Passed ${checks.filter(Boolean).length}/${checks.length} checks.`);
  process.exitCode = checks.every(Boolean) ? 0 : 1;
} finally {
  mock.closeAllConnections();
  mock.close();
  await Promise.all([stop(chrome), stop(app)]);
  await rm(lab, { recursive: true, force: true, maxRetries: 3 });
}
