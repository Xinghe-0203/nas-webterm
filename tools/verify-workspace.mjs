// Isolated Linux only. Real tmux server is external to the application; test
// never opens an existing socket or kills a server. Node >=22 + tmux >=3.3.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { chmod, copyFile, lstat, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const [binArg, tmuxArg, testMode] = process.argv.slice(2);
assert.ok(testMode === undefined || testMode === '--missing-only');
assert.ok(binArg && tmuxArg, 'usage: node tools/verify-workspace.mjs BUILT_BINARY ABSOLUTE_TMUX');
const bin = resolve(binArg), tmux = resolve(tmuxArg);
const home = await mkdtemp(join(tmpdir(), 'nwt-ws-')), name = 'lab-' + randomUUID().slice(0, 12);
const probe = createServer().listen(0, '127.0.0.1');
await once(probe, 'listening');
const port = probe.address().port;
await new Promise(r => probe.close(r));
const base = 'http://127.0.0.1:' + port + '/app/nas-webterm', app = 'test-' + name;
const env = { HOME: home, PATH: '/usr/bin:/bin', LANG: 'C.UTF-8', TERM: 'xterm-256color', SHELL: '/bin/bash' };
let service, serviceDone, label, inode, log = '', peers = [];
const api = async (p, method='GET') => {
  const r = await fetch(base + '/api/' + p, {method, signal:AbortSignal.timeout(1500)});
  assert.equal(r.status, 200); return (await r.json()).data;
};
async function wait(fn, message, ms = 7000) {
  const end = Date.now()+ms;
  while (Date.now()<end) {
    if (await fn()) return;
    await delay(35);
  }
  throw Error(message + ' ' + log.slice(-1500));
}
async function start() {
  service = spawn(bin, ['--host','127.0.0.1','--port',String(port),'--require-admin','false',
    '--app-name',app,'--ui-dir',home,'--cwd',home,'--shell','/bin/bash'], {env,stdio:['ignore','pipe','pipe']});
  serviceDone = once(service, 'exit');
  for (const p of [service.stdout, service.stderr]) p.on('data',d => {log = (log+d).slice(-8000);});
  await wait(async () => {
    assert.equal(service.exitCode,null,'fixture service exited');
    return await api('healthz').then(v=>v.app === app,()=>false);
  },'service not ready');
}
async function stop() {
  for (const p of peers) p.ws.close();
  peers = [];
  if (!service) return;
  const s = service; service = null;
  if (s.exitCode === null) s.kill('SIGTERM');
  const t = setTimeout(()=>s.kill('SIGKILL'),6000);
  try { await serviceDone; } finally {clearTimeout(t);}
}
const tm = (...args) => execFileSync(tmux,['-N','-L',label,...args],{env,encoding:'utf8',timeout:2000}).trim();
async function tab() {
  const cmd = '"$NAS_WEBTERM_BIN" --attach-workspace ' + name;
  const ws = new WebSocket(base.replace('http:', 'ws:')+'/api/ws?cmd='+encodeURIComponent(cmd));
  ws.binaryType = 'arraybuffer'; const term = {ws, sid:null, output:'', error:null}; peers.push(term);
  ws.onmessage = ({data}) => {
    const b = Buffer.from(data);
    if (b[0]===3) term.sid = JSON.parse(b.subarray(1)).sid;
    if (b[0]===4) term.error = b.subarray(1).toString();
    if (b[0]===1) term.output = (term.output+b.subarray(1)).slice(-65536);
  };
  ws.onerror = () => {term.error = 'ws failed';};
  await wait(()=>{assert.equal(term.error,null);return term.sid;},'no PTY');
  return term;
}
async function attach() {
  const term = await tab();
  await wait(()=>tm('display-message','-p','-t','='+name+':','#{session_attached}')==='1','not attached: '+term.output);
  return term;
}
const input = (t,s) => t.ws.send(Buffer.from('\x01'+s+'\r'));
try {
  await mkdir(join(home,'.local/bin'),{recursive:true});
  await copyFile(tmux,join(home,'.local/bin/tmux'));
  await chmod(join(home,'.local/bin/tmux'),0o700);
  await writeFile(join(home,'.bashrc'), "PS1='fixture> '\n");
  await start();
  label = (await api('config')).workspaceSocket;
  assert.ok(['nas-webterm','nas-webterm-assistant'].includes(label));
  const sock = '/tmp/tmux-'+process.getuid()+'/'+label;
  const absent = await lstat(sock).then(()=>false,e=>{ if(e.code==='ENOENT')return true; throw e;});
  assert.ok(absent,'refusing to use an existing tmux socket; use a disposable test account');
  const missing = await tab();
  await wait(()=>missing.output.includes('持久工作区：') && missing.output.includes('tmux'), 'no missing-workspace error');
  input(missing,'printf "ordinary-shell=%d\\n" "$((12*13))"');
  await wait(()=>missing.output.includes('ordinary-shell=156'),'shell did not recover');
  await api('sessions/'+encodeURIComponent(missing.sid),'DELETE');missing.ws.close();
  assert.equal(await lstat(sock).then(()=>true,e=>{ if(e.code==='ENOENT')return false; throw e;}),false);
  console.log('PASS: absent external workspace visibly refused without creating socket; real ordinary shell remains usable.');
  if (testMode !== '--missing-only') {
  // -f /dev/null: no local hooks/plugins. One finite-lived, random-named shell.
  execFileSync('/usr/bin/setpriv',['--no-new-privs',tmux,'-f','/dev/null','-L',label,'new-session','-d','-s',name,'/bin/bash','--noprofile','--norc','-i'],
    {env,timeout:3000,stdio:['ignore','ignore','pipe']});
  inode = (await lstat(sock)).ino;
  const pane = tm('display-message','-p','-t','='+name+':','#{pane_pid}');
  assert.match(pane,/^[0-9]+$/);
  const t = await attach(); input(t,'export NWT_STICKY=$((17*19)); printf "first=%d\\n" "$NWT_STICKY"');
  await wait(()=>t.output.includes('first=323'),'input did not reach external pane');
  await api('sessions/'+encodeURIComponent(t.sid),'DELETE'); t.ws.close();
  await wait(()=>tm('display-message','-p','-t','='+name+':','#{session_attached}')==='0','client did not detach');
  const r = await attach();
  await stop(); await start();
  assert.deepEqual(await api('sessions'),[],'ordinary PTYs must be gone on restart');
  assert.equal(tm('display-message','-p','-t','='+name+':','#{pane_pid}'),pane,'pane was replaced');
  const u = await attach();
  input(u,'printf "restored=%d\\n" "$NWT_STICKY"');
  await wait(()=>u.output.includes('restored=323'),'state lost on service restart');
  assert.notEqual(t.sid,r.sid);assert.notEqual(r.sid,u.sid);
  console.log('PASS: real tmux/PTY/HTTP/WS attach, close, app stop/start, same pane PID and shell variable; ordinary PTY ids replaced.');
  }
} finally {
  await stop();
  if (inode && (await lstat('/tmp/tmux-'+process.getuid()+'/'+label).catch(()=>({}))).ino === inode) {
    // Never kill an unrelated session, socket or server.
    try { tm('kill-session','-t','='+name); } catch {}
  }
  await rm(home,{recursive:true,force:true});
}
