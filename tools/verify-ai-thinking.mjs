#!/usr/bin/env node
/**
 * AI 思考过程 / 悬浮窗回归（浏览器）。
 *
 * 前置：应用以开发模式启动，AI 配置指向 `tools/mock-ai.mjs --reasoning`。
 *
 * 覆盖：
 *   1. AI 面板默认关闭，右下角有圆点；点圆点才打开悬浮窗；
 *   2. 模型思考时出现可展开的「思考过程」卡片，正文实时追加；
 *   3. 未手动展开的思考卡始终收起，助手正文与思考、命令左对齐；
 *   4. 命令执行后的最终结论留在面板与 /api/ai/history 里；
 *   5. 刷新页面后仍默认关闭；主动选取旧对话后，思考卡、命令卡与最终结论都按原样恢复。
 *
 * 用法：
 *   node tools/verify-ai-thinking.mjs --url http://127.0.0.1:18086/app/nas-webterm-ai/
 */

import { approveDiskFixture } from './fixture-approval-ui.mjs';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const args = {};
for (let i = 2; i < process.argv.length; i += 1) {
  if (!process.argv[i].startsWith('--')) continue;
  const key = process.argv[i].slice(2);
  const next = process.argv[i + 1];
  if (next === undefined || next.startsWith('--')) continue;
  args[key] = next;
  i += 1;
}

const BASE = (args.url || 'http://127.0.0.1:18086/app/nas-webterm-ai/').replace(/\/+$/, '');
const CHROME = args.chrome || process.env.CHROME_BIN || 'chromium';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const checks = [];
function check(name, ok, detail = '') {
  checks.push({ name, ok: Boolean(ok), detail });
  console.log(`${ok ? '\x1b[32m✓\x1b[0m' : '\x1b[31m✗\x1b[0m'} ${name}${detail ? `  ${detail}` : ''}`);
}

class Cdp {
  constructor(ws) {
    this.ws = ws;
    this.seq = 0;
    this.pending = new Map();
    ws.onmessage = (event) => {
      const msg = JSON.parse(event.data);
      if (msg.id && this.pending.has(msg.id)) {
        this.pending.get(msg.id)(msg);
        this.pending.delete(msg.id);
      }
    };
  }

  send(method, params = {}) {
    return new Promise((resolve) => {
      const id = (this.seq += 1);
      this.pending.set(id, resolve);
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async eval(expression) {
    const msg = await this.send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
      userGesture: true,
    });
    const payload = msg.result || {};
    if (payload.exceptionDetails) {
      throw new Error(`页面内执行失败: ${JSON.stringify(payload.exceptionDetails).slice(0, 300)}`);
    }
    return payload.result ? payload.result.value : undefined;
  }
}

async function waitFor(cdp, expr, timeout = 10000, step = 100) {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    const value = await cdp.eval(expr);
    if (value) return value;
    await sleep(step);
  }
  return null;
}

/** 从面板输入框发送一条消息。 */
async function sendFromPanel(cdp, text) {
  await cdp.eval("document.querySelector('.ai-input').focus()");
  await sleep(150);
  await cdp.send('Input.insertText', { text });
  await sleep(150);
  for (let i = 0; i < 3; i += 1) {
    await cdp.eval(`(() => {
      const input = document.querySelector('.ai-input');
      input?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
      return true;
    })()`);
    await sleep(300);
    if ((await cdp.eval("document.querySelector('.ai-input')?.value")) === '') return true;
  }
  return false;
}

(async () => {
  const port = 9700 + Math.floor(Math.random() * 80);
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'wt-think-'));
  const chrome = spawn(
    CHROME,
    [
      '--headless=new', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage',
      '--no-first-run', '--no-default-browser-check',
      `--user-data-dir=${profile}`, `--remote-debugging-port=${port}`,
      '--window-size=1440,900', 'about:blank',
    ],
    { stdio: 'ignore' },
  );

  let ws = null;
  try {
    let ready = false;
    for (let i = 0; i < 120 && !ready; i += 1) {
      try { ready = (await fetch(`http://127.0.0.1:${port}/json/version`)).ok; } catch { /* wait */ }
      if (!ready) await sleep(150);
    }
    if (!ready) throw new Error('Chromium 未就绪');

    let target = null;
    for (let i = 0; i < 80 && !target; i += 1) {
      const res = await fetch(`http://127.0.0.1:${port}/json/new?${encodeURIComponent(`${BASE}/`)}`, { method: 'PUT' });
      if (res.ok) target = await res.json();
      else await sleep(200);
    }
    if (!target) throw new Error('无法创建页面');

    ws = new WebSocket(target.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
    const cdp = new Cdp(ws);
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: 1440, height: 900, deviceScaleFactor: 1, mobile: false,
    });

    // 清空历史与本浏览器记住的会话，保证从干净状态开始。
    await fetch(`${BASE}/api/ai/history`, { method: 'DELETE' });
    await cdp.eval("try { localStorage.removeItem('nas-webterm.aiConversation'); } catch (e) {}");
    await cdp.eval('location.reload()');
    await sleep(1800);
    await waitFor(cdp, 'window.__webterm__ && window.__webterm__.activeSid', 15000);

    check('AI 面板默认关闭', (await cdp.eval('window.__webterm__.aiVisible')) === false);
    check(
      '右下角默认显示圆点入口',
      (await cdp.eval("document.querySelector('#ai-launcher .ai-launcher-dot')?.getBoundingClientRect().width > 10 && !document.getElementById('ai-launcher').hidden")) === true,
    );
    await cdp.eval("document.getElementById('ai-launcher').click()");
    const visible = await waitFor(cdp, 'window.__webterm__.aiVisible', 6000);
    check('点圆点打开悬浮窗', visible === true);
    check(
      '打开后圆点收起',
      (await cdp.eval("document.getElementById('ai-launcher')?.hidden")) === true,
    );

    await waitFor(cdp, "document.querySelector('.ai-input')?.placeholder?.includes('Enter')", 8000);
    check('面板输入框能发送消息', (await sendFromPanel(cdp, '帮我看看磁盘')) === true);

    // 思考事件比命令先到：先确认卡片出现且默认收起，再确认正文在追加。
    const thinkCard = await waitFor(cdp, "document.querySelector('.ai-think')", 8000);
    check('思考卡在回复前出现', Boolean(thinkCard));
    check(
      '思考过程中卡片默认收起',
      (await cdp.eval("document.querySelector('.ai-think-body')?.hidden === true")) === true,
    );
    const thinking = await waitFor(
      cdp,
      "document.querySelector('.ai-think .ai-think-text')?.textContent?.includes('先看整体')",
      10000,
    );
    check('思考过程正文实时追加', Boolean(thinking));
    await cdp.eval("document.querySelector('.ai-think button[aria-expanded=false]').click()");
    check('默认仅显示各轮摘要', await cdp.eval("document.querySelector('.ai-think-detail')?.hidden === true"));
    await cdp.eval("document.querySelector('.ai-think-row').click()");
    check('可手动查看正在追加的思考', await cdp.eval("document.querySelector('.ai-think-detail')?.hidden === false"));
    await approveDiskFixture(cdp, waitFor);

    await waitFor(cdp, "document.querySelector('.ai-send')?.hidden === false", 30000);
    await sleep(500);

    check(
      '助手正文与思考、命令左对齐',
      (await cdp.eval("(() => { const rows = ['.ai-msg-assistant .ai-md', '.ai-think-badge', '.ai-step-badge'].map(sel => document.querySelector(sel)?.getBoundingClientRect().left); return !document.querySelector('.ai-avatar') && Math.max(...rows) - Math.min(...rows) < 1; })()")) === true,
    );
    check(
      '不存在空助手回复',
      (await cdp.eval(
        "Array.from(document.querySelectorAll('.ai-msg-assistant .ai-md')).every((el) => el.textContent.trim().length > 0)",
      )) === true,
    );
    check(
      '完成后仍保留手动展开状态',
      (await cdp.eval("document.querySelector('.ai-think-body')?.hidden === false")) === true,
    );
    const liveText = String(
      await cdp.eval(
        "Array.from(document.querySelectorAll('.ai-msg-assistant .ai-md')).map((e) => e.textContent).join('|')",
      ),
    );
    check(
      '命令后的最终结论显示在面板里',
      liveText.includes('结论') && liveText.includes('/vol2'),
      liveText.slice(-80),
    );

    const list = await (await fetch(`${BASE}/api/ai/history`)).json();
    const id = list?.data?.items?.[0]?.id;
    const conv = id ? (await (await fetch(`${BASE}/api/ai/history/${id}`)).json())?.data : null;
    const turn = conv?.turns?.[0];
    check(
      '历史记录保存了最终结论',
      Boolean(turn?.assistant?.includes('结论')),
      String(turn?.assistant ?? '').slice(0, 60),
    );
    check(
      '历史记录保存了思考块',
      (turn?.blocks ?? []).some((b) => b.type === 'thinking' && String(b.text).includes('先看整体')),
      (turn?.blocks ?? []).map((b) => b.type).join(','),
    );

    // 刷新后默认仍关闭；再点小球默认新对话，历史仍可主动打开。
    await cdp.eval('location.reload()');
    await sleep(2000);
    await waitFor(cdp, 'window.__webterm__ && window.__webterm__.activeSid', 15000);
    check('刷新后 AI 面板仍默认关闭', (await cdp.eval('window.__webterm__.aiVisible')) === false);
    await cdp.eval("document.getElementById('ai-launcher').click()");
    check('刷新后打开为空白新对话', await cdp.eval("document.querySelectorAll('.ai-msg-user').length === 0"));
    await cdp.eval("document.getElementById('ai-panel-history').click()");
    await waitFor(cdp, "document.querySelector('#ai-history-list .ai-history-open')", 6000);
    await cdp.eval("document.querySelector('#ai-history-list .ai-history-open').click()");
    await waitFor(cdp, "document.querySelectorAll('.ai-msg-user').length > 0", 12000);

    const restoredText = String(
      await cdp.eval(
        "Array.from(document.querySelectorAll('.ai-msg-assistant .ai-md')).map((e) => e.textContent).join('|')",
      ),
    );
    check(
      '刷新恢复后最终结论与原来一致',
      restoredText.includes('结论') && restoredText.includes('/vol2'),
      restoredText.slice(-80),
    );
    const thinkCount = Number(await cdp.eval("document.querySelectorAll('.ai-think').length"));
    check('本轮历史合为一个表，包含多条记录', thinkCount === 1 && await cdp.eval("document.querySelectorAll('.ai-think-row').length >= 2"), `groups=${thinkCount}`);
    check(
      '恢复的思考卡默认收起',
      (await cdp.eval("Array.from(document.querySelectorAll('.ai-think-body')).every((b) => b.hidden)")) === true,
    );
    check('刷新恢复后命令卡片还在', (await cdp.eval("document.querySelector('.ai-step') !== null")) === true);
  } finally {
    if (ws) ws.close();
    try { chrome.kill('SIGKILL'); } catch { /* noop */ }
    try { fs.rmSync(profile, { recursive: true, force: true }); } catch { /* noop */ }
  }

  const failed = checks.filter((c) => !c.ok);
  console.log(`\n结果：${checks.length - failed.length}/${checks.length} 通过`);
  if (failed.length) {
    for (const f of failed) console.log(`  ✗ ${f.name} ${f.detail}`);
    process.exit(1);
  }
})();
