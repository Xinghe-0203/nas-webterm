// Isolated Linux only. Real tmux server is external to the application; test
// never opens an existing socket or kills a server. Node >=22 + tmux >=3.3.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { constants } from 'node:fs';
import { chmod, copyFile, lstat, mkdir, mkdtemp, open, readFile, rm, unlink, writeFile } from 'node:fs/promises';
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
const env = { HOME: home, PATH: '/usr/bin:/bin', LANG: 'C.UTF-8', TERM: 'xterm-256color', SHELL: '/bin/bash', TMUX_TMPDIR: '/tmp' };
let service, serviceDone, label, socketPath, pinnedSocket, socketIdentity, server, paneProcess, log = '', peers = [];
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
// Every subsequent command reaches the test-created Unix socket inode, even
// if its pathname is unexpectedly replaced. Linux O_PATH is octal 010000000.
const tm = (...args) => {
  assert.ok(pinnedSocket, 'no fixture workspace socket');
  return execFileSync(tmux,['-N','-S','/proc/self/fd/3',...args],{
    env,encoding:'utf8',timeout:2000,stdio:['ignore','pipe','pipe',pinnedSocket.fd]
  }).trim();
};
async function socketStat() {
  return lstat(socketPath,{bigint:true}).catch(e=>{ if(e.code==='ENOENT')return null;throw e; });
}
async function procInfo(pid) {
  const raw = await readFile('/proc/'+pid+'/stat','utf8').catch(e=>{ if(e.code==='ENOENT')return null;throw e; });
  if (raw===null) return null;
  const fields = raw.slice(raw.lastIndexOf(')')+1).trim().split(/\s+/);
  return {pid,state:fields[0],start:fields[19]};
}
async function running(proc) {
  if (!proc) return false;
  const seen = await procInfo(proc.pid);
  return seen!==null && seen.start===proc.start && !['Z','X'].includes(seen.state);
}
async function cleanWorkspace() {
  if (!pinnedSocket) return;
  try {
    assert.ok(server && socketIdentity,'workspace creation lacked verified server identity');
    if (await running(server)) {
      assert.deepEqual(tm('list-sessions','-F','#{session_name}').split('\n'),[name],
        'refusing to terminate a workspace with unrelated sessions');
      assert.equal(tm('display-message','-p','-t','='+name+':','#{pid}'),String(server.pid));
      tm('kill-server');
    }
    await wait(async()=>!(await running(server)) && !(await running(paneProcess)), 'fixture tmux server/pane did not exit');
    // tmux 3.x may leave a filesystem socket behind after normal server exit.
    // Only the disposable fixture may unlink it, after proving the server is
    // gone and the path still denotes the originally recorded socket inode.
    const current = await socketStat();
    if (current) {
      assert.ok(current.isSocket() && current.uid===socketIdentity.uid &&
        current.dev===socketIdentity.dev && current.ino===socketIdentity.ino,
        'fixture socket path changed: refusing to unlink');
      await unlink(socketPath);
    }
    assert.equal(await socketStat(),null,'fixture socket survived cleanup');
    console.log('PASS: verified external fixture server and pane exited; exact socket cleaned.');
  } finally { await pinnedSocket.close(); }
}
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
  socketPath = '/tmp/tmux-'+process.getuid()+'/'+label;
  assert.equal(await socketStat(),null,'refusing to use an existing tmux socket; use a disposable test account');
  const missing = await tab();
  await wait(()=>missing.output.includes('持久工作区：') && missing.output.includes('tmux'), 'no missing-workspace error');
  input(missing,'printf "ordinary-shell=%d\\n" "$((12*13))"');
  await wait(()=>missing.output.includes('ordinary-shell=156'),'shell did not recover');
  await api('sessions/'+encodeURIComponent(missing.sid),'DELETE');missing.ws.close();
  assert.equal(await socketStat(),null);
  console.log('PASS: absent external workspace visibly refused without creating socket; real ordinary shell remains usable.');
  if (testMode !== '--missing-only') {
  // -f /dev/null: no local hooks/plugins. One finite-lived, random-named shell.
  execFileSync('/usr/bin/setpriv',['--no-new-privs',tmux,'-f','/dev/null','-L',label,'new-session','-d','-s',name,'/bin/bash','--noprofile','--norc','-i'],
    {env,timeout:3000,stdio:['ignore','ignore','pipe']});
  pinnedSocket = await open(socketPath,0o10000000|constants.O_NOFOLLOW);
  socketIdentity = await pinnedSocket.stat({bigint:true});
  assert.ok(socketIdentity.isSocket() && socketIdentity.uid===BigInt(process.getuid()),
    'fixture socket ownership not established');
  server = await procInfo(Number(tm('display-message','-p','-t','='+name+':','#{pid}')));
  assert.ok(server && server.pid>1 && await running(server),'fixture server not alive');
  const pane = tm('display-message','-p','-t','='+name+':','#{pane_pid}');
  assert.match(pane,/^[0-9]+$/);
  paneProcess = await procInfo(Number(pane));
  assert.ok(paneProcess && paneProcess.pid>1 && await running(paneProcess),'fixture pane shell not alive');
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
  try { await stop(); }
  finally { try { await cleanWorkspace(); } finally { await rm(home,{recursive:true,force:true}); } }
}
