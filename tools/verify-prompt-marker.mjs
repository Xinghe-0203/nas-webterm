#!/usr/bin/env node
/**
 * 提示符完成标记回归（AI 版）——验证 bash 的 rcfile 不会被用户的 .bashrc 覆盖。
 *
 * 背景：AI agent 靠 `PROMPT_COMMAND` 在每条命令结束后输出
 * `ESC]1337;nas-webterm-prompt:<会话 id>;<shell pid>;<退出码>BEL` 来判断
 * 「命令真的跑完了」。如果只把 PROMPT_COMMAND 塞进环境变量，
 * starship / oh-my-posh / 用户自己的 .bashrc 会把它覆盖，标记消失，
 * agent 只能退回「输出安静 900ms」的猜测——apt / docker pull 中途停顿
 * 会被误判成完成，下一条命令就写进还在运行的程序里。
 *
 * 现在服务端用 --rcfile 加载用户的 .bashrc 之后再把标记函数挂到
 * PROMPT_COMMAND 最前面。本脚本构造一个「故意覆盖 PROMPT_COMMAND」的
 * .bashrc，然后断言：
 *   1. 用户 .bashrc 确实被执行（PS1 生效）；
 *   2. 初始提示符带完成标记，退出码 0；
 *   3. 执行 `false` 后的标记退出码是 1（标记在最前面才拿得到真实退出码）；
 *   4. 删除会话后临时 rcfile 被清理。
 *
 * 用法：node tools/verify-prompt-marker.mjs --bin <AI 版二进制> [--port 18150]
 * 不需要 ui-dir / ai-config：只走 WebSocket。
 */

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const args = {};
for (let i = 2; i < process.argv.length; i += 1) {
  if (!process.argv[i].startsWith('--')) continue;
  const key = process.argv[i].slice(2);
  const next = process.argv[i + 1];
  if (next === undefined || next.startsWith('--')) {
    args[key] = true;
  } else {
    args[key] = next;
    i += 1;
  }
}

const BIN = args.bin || '';
if (!BIN || !fs.existsSync(BIN)) {
  console.error('用法: node tools/verify-prompt-marker.mjs --bin <AI 版二进制> [--port 18150]');
  process.exit(2);
}
const PORT = Number(args.port || 18150);
const PREFIX = '/app/nas-webterm-ai';
const BASE = `http://127.0.0.1:${PORT}${PREFIX}`;

const checks = [];
function check(name, ok, detail = '') {
  checks.push({ name, ok: Boolean(ok), detail });
  console.log(`${ok ? '\x1b[32m✓\x1b[0m' : '\x1b[31m✗\x1b[0m'} ${name}${detail ? `  ${detail}` : ''}`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'nwt-marker-'));
const HOME = path.join(TMP, 'home');
const TMPDIR = path.join(TMP, 'tmp');
const UI = path.join(TMP, 'ui');
for (const dir of [HOME, TMPDIR, UI]) fs.mkdirSync(dir, { recursive: true });
// 故意覆盖 PROMPT_COMMAND 的 .bashrc：旧实现（只靠环境变量）在这里就会丢标记
fs.writeFileSync(
  path.join(HOME, '.bashrc'),
  [
    "PS1='NASWT_PS1> '",
    "PROMPT_COMMAND=':'",
    "alias marker-check='echo alias-works'",
    '',
  ].join('\n'),
);

const server = spawn(BIN, [
  '--host', '127.0.0.1',
  '--port', String(PORT),
  '--ui-dir', UI,
  '--gateway-prefix', PREFIX,
  '--app-name', 'nas-webterm-ai',
  '--cwd', HOME,
  '--shell', '/bin/bash',
  '--require-admin', 'false',
  '--ai-config', path.join(TMP, 'ai.json'),
  '--log-file', path.join(TMP, 'server.log'),
], {
  stdio: 'ignore',
  env: { ...process.env, HOME, TMPDIR },
});

let cleanupDone = false;
function cleanup() {
  if (cleanupDone) return;
  cleanupDone = true;
  try { server.kill('SIGTERM'); } catch { /* 忽略 */ }
  setTimeout(() => {
    try { server.kill('SIGKILL'); } catch { /* 忽略 */ }
    fs.rmSync(TMP, { recursive: true, force: true });
  }, 300);
}
process.on('exit', cleanup);
process.on('SIGINT', () => { cleanup(); process.exit(130); });

function finish() {
  const pass = checks.filter((c) => c.ok).length;
  const fail = checks.length - pass;
  console.log(`\n结果：${pass} 通过，${fail} 失败`);
  cleanup();
  process.exit(fail === 0 ? 0 : 1);
}

async function waitHttp() {
  for (let i = 0; i < 60; i += 1) {
    try {
      const res = await fetch(`${BASE}/api/healthz`);
      if (res.ok) return true;
    } catch { /* 继续等 */ }
    await sleep(200);
  }
  return false;
}

async function main() {
  if (!(await waitHttp())) {
    console.error('服务没有在 12 秒内就绪');
    cleanup();
    process.exit(1);
  }
  const ws = new WebSocket(
    `ws://127.0.0.1:${PORT}${PREFIX}/api/ws?cols=120&rows=32`,
  );
  ws.binaryType = 'arraybuffer';
  let sid = '';
  let out = '';
  let ready = false;
  const waitMarker = async (code, timeoutMs) => {
    const started = Date.now();
    while (Date.now() - started < timeoutMs) {
      // 输出里会累积多条标记（每条命令一条）：要找的是「任意一条退出码为 code」
      // 的标记，不能只看第一个（第一条永远是初始提示符的 0）。
      const re = new RegExp(`nas-webterm-prompt:${sid};[0-9]+;([0-9]+)\x07`, 'g');
      let m;
      let hit = null;
      while ((m = re.exec(out)) !== null) {
        if (Number(m[1]) === code) hit = m;
      }
      if (hit) return hit;
      await sleep(100);
    }
    return null;
  };

  const opened = await new Promise((resolve, reject) => {
    ws.addEventListener('open', () => resolve(true));
    ws.addEventListener('error', () => reject(new Error('WebSocket 连接失败')));
  }).catch(() => false);
  if (!opened) {
    check('WebSocket 连接', false);
    finish();
    return;
  }
  ws.addEventListener('message', (event) => {
    const raw = typeof event.data === 'string' ? null : new Uint8Array(event.data);
    if (!raw || raw.length === 0) return;
    const kind = raw[0];
    const payload = raw.subarray(1);
    if (kind === 0x03) {
      try {
        const info = JSON.parse(new TextDecoder().decode(payload));
        sid = String(info.sid || '');
        ready = true;
      } catch { /* 忽略 */ }
    } else if (kind === 0x01) {
      out += new TextDecoder().decode(payload);
    }
  });

  const startedAt = Date.now();
  while (!ready && Date.now() - startedAt < 5000) await sleep(50);
  check('会话已就绪', ready, ready ? `sid=${sid}` : '');
  if (!ready) { finish(); return; }

  // 初始提示符：.bashrc 的 PS1 生效 + 完成标记（退出码 0）
  const first = await waitMarker(0, 5000);
  check('用户 .bashrc 已执行（PS1 生效）', out.includes('NASWT_PS1>'), '');
  check('初始提示符带完成标记（退出码 0）', Boolean(first), '');
  check(
    'PROMPT_COMMAND 被 .bashrc 覆盖后标记仍然存在',
    Boolean(first),
    '（这一步在旧实现里会失败）',
  );

  // 执行 false：标记的退出码必须是 1（函数挂在 PROMPT_COMMAND 最前面才拿得到 $?）
  const send = (text) => {
    const body = new TextEncoder().encode(text);
    const frame = new Uint8Array(body.length + 1);
    frame[0] = 0x01;
    frame.set(body, 1);
    ws.send(frame);
  };
  const before = out.length;
  send('false\r');
  await sleep(100);
  const after = await waitMarker(1, 5000);
  check(
    'false 之后的标记退出码为 1',
    Boolean(after),
    after ? '' : `输出尾部：${JSON.stringify(out.slice(-200))}`,
  );
  check('命令回显出现', out.slice(before).includes('false'), '');

  // Locate the *actual* Bash --rcfile from its authenticated session marker.
  // Do not trust TMPDIR or scan /tmp, where other instances may be running.
  let rcPath = '';
  let rcDir = '';
  let proof = false;
  try {
    const shellPid = first?.[0].split(';')[1] || '';
    if (!/^[0-9]+$/.test(shellPid)) throw new Error('invalid marker PID');
    const shellArgv = fs.readFileSync(`/proc/${shellPid}/cmdline`, 'utf8').split('\0');
    const i = shellArgv.indexOf('--rcfile');
    const candidate = i >= 0 ? shellArgv[i + 1] : '';
    if (!candidate || !/^s[0-9]+-[a-f0-9]{32}$/.test(sid)) throw new Error('invalid session rcfile');
    rcDir = path.dirname(candidate);
    if (!/^\/tmp\/\.naswt-rcbox-[a-zA-Z0-9]{6}$/.test(rcDir)
        || path.basename(candidate) !== `.naswt-rc-${sid}`) throw new Error('unexpected rcfile path');
    rcPath = candidate;
    const f = fs.lstatSync(rcPath);
    const d = fs.lstatSync(rcDir);
    proof = f.isFile() && f.nlink === 1 && f.uid === process.getuid() && (f.mode & 0o777) === 0o600
      && d.isDirectory() && d.uid === process.getuid() && (d.mode & 0o777) === 0o700
      && fs.readFileSync(rcPath, 'utf8').includes(`nas-webterm-prompt:${sid};`);
  } catch (err) {
    console.error('rcfile evidence:', String(err));
  }
  check('会话已生成专属 rcfile（真实 Bash 参数、会话标记、0600、所有者、私有目录）', proof);
  ws.close();
  const response = await fetch(`${BASE}/api/sessions/${encodeURIComponent(sid)}`, { method: 'DELETE', headers: { Origin: `http://127.0.0.1:${PORT}` } });
  for (let i = 0; i < 30 && rcPath && fs.existsSync(rcPath); i++) await sleep(100);
  check('删除会话后专属 rcfile 与目录已清理', response.ok && proof && !fs.existsSync(rcPath) && !fs.existsSync(rcDir));

  finish();
}

main().catch((e) => {
  console.error(e);
  cleanup();
  process.exit(1);
});
