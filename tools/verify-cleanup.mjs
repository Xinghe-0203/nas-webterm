#!/usr/bin/env node
// Real Bash / HTTP / WebSocket lifecycle on an explicitly local Linux fixture.
// Jobs have short finite lifetimes. Never signal a host PID found via ps/grep.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';

const i = process.argv.indexOf('--url');
const base = new URL(i < 0 ? 'http://127.0.0.1:18086/app/nas-webterm/' : process.argv[i + 1]);
assert.ok(['127.0.0.1', 'localhost', '[::1]'].includes(base.hostname), 'use a disposable loopback server');
base.pathname = base.pathname.replace(/\/+$/, '') + '/';
const prefix = 'nwt-cleanup-' + randomUUID() + '-';
const job = label => `/bin/bash -c 'exec -a ${prefix}${label} sleep 25'`;
const owned = [];
async function jobs() {
  // Only argv[0] of our randomized, bounded fixture jobs counts. Shell command
  // echoes and PID reuse do not count. /proc entries may disappear mid-scan.
  const names = new Set();
  for (const entry of await readdir('/proc')) {
    if (!/^\d+$/.test(entry)) continue;
    try {
      const args = await readFile('/proc/' + entry + '/cmdline');
      const name = args.subarray(0, args.indexOf(0)).toString();
      if (name.startsWith(prefix)) names.add(name.slice(prefix.length));
    } catch { /* another process exited or isn't readable */ }
  }
  return names;
}

async function wait(check, message, timeout = 4000) {
  const until = performance.now() + timeout;
  while (!(await check())) {
    if (performance.now() > until) throw new Error(message);
    await sleep(25);
  }
}
async function shell() {
  const url = new URL('api/ws', base);
  url.protocol = base.protocol === 'https:' ? 'wss:' : 'ws:';
  url.searchParams.set('shell_only', 'true');
  const ws = new WebSocket(url);
  ws.binaryType = 'arraybuffer';
  const term = {ws, id: null, exited: false, error: null};
  owned.push(term);
  ws.addEventListener('error', () => { term.error = 'WebSocket connection failed'; });
  ws.addEventListener('message', ({data}) => {
    const frame = Buffer.from(data);
    if (frame[0] === 3) term.id = JSON.parse(frame.subarray(1)).sid;
    if (frame[0] === 2) term.exited = true;
    if (frame[0] === 4) term.error = frame.subarray(1).toString();
  });
  await wait(() => { assert.equal(term.error, null); return term.id; }, 'missing READY');
  return term;
}
function send(term, command) {
  term.ws.send(Buffer.from('\x01' + command + '\n'));
}
async function remove(term) {
  term.ws.close();
  if (!term.id) return;
  const response = await fetch(new URL('api/sessions/' + encodeURIComponent(term.id), base),
    {method: 'DELETE', signal: AbortSignal.timeout(4000)});
  assert.ok([200, 404].includes(response.status), 'DELETE failed: ' + response.status);
}

try {
  const keep = await shell();
  send(keep, job('neighbor'));
  const first = await shell();
  send(first, `${job('bg')} & setsid ${job('escaped')} </dev/null >/dev/null 2>&1 & env -i PATH=/usr/bin:/bin ${job('scrubbed')} & ${job('fg')}`);
  await wait(async () => (await jobs()).size === 5, 'foreground/background/setsid/clean-env fixture failed to start');
  await remove(first);
  await wait(async () => {const live = await jobs(); return live.size === 1 && live.has('neighbor');},
    'DELETE must clean its four jobs and preserve the other live terminal');
  console.log('PASS: DELETE cleaned foreground, background, disowned session and cleared-env job; neighboring PTY survived');

  const second = await shell();
  send(second, `setsid ${job('after-exit')} </dev/null >/dev/null 2>&1 & disown`);
  await wait(async () => (await jobs()).has('after-exit'), 'escaped child never started');
  send(second, 'exit 0');
  await wait(() => second.exited, 'shell did not exit');
  assert.ok((await jobs()).has('after-exit'), 'child must still be alive before reaping');
  await remove(second);
  await wait(async () => {const live = await jobs(); return live.size === 1 && live.has('neighbor');},
    'exited shell cleanup did not preserve unrelated PTY or reclaim its tagged child');
  console.log('PASS: naturally exited shell cleaned up its remaining independent child without stale leader PID signals');

  await remove(keep);
  await wait(async () => !(await jobs()).size, 'test jobs still running');
  const list = await (await fetch(new URL('api/sessions', base),
    {signal: AbortSignal.timeout(4000)})).json();
  assert.ok(Array.isArray(list.data) && owned.every(t => !list.data.some(s => s.id === t.id)));
  console.log('PASS: only test sessions removed; all bounded test jobs stopped');
} finally {
  for (const term of owned) await remove(term).catch(() => {});
}
