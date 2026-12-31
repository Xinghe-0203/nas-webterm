#!/usr/bin/env node
// Own disposable Linux service only. No URL option, credentials, shell history,
// user devices, external connectivity or browser automation. Node >=22.
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {randomUUID} from 'node:crypto';
import {createServer} from 'node:net';
import {mkdtemp, mkdir, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {parseArgs} from 'node:util';
import {setTimeout as sleep} from 'node:timers/promises';

const {values:arg} = parseArgs({options:{
  bin:{type:'string'}, seconds:{type:'string',default:'15'}, sessions:{type:'string',default:'4'},
  rows:{type:'string',default:'128'}, interval:{type:'string',default:'1'},
  'rss-mib':{type:'string',default:'256'}, json:{type:'string'},
}});
function number(key,min,max) {
  const value=Number(arg[key]); assert.ok(Number.isInteger(value)&&value>=min&&value<=max,`invalid --${key} (${min}–${max})`);return value;
}
assert.ok(arg.bin,'--bin must point to a locally built/tested binary');
const seconds=number('seconds',3,72*3600), count=number('sessions',2,16), rows=number('rows',4,4096),
      interval=number('interval',0,60), rssCap=number('rss-mib',16,2048);
const tmp=await mkdtemp(join(tmpdir(),'wt-soak-')), name='soak-'+randomUUID(), home=join(tmp,'home');
const server=createServer(); server.listen(0,'127.0.0.1'); await once(server,'listening');
const port=server.address().port; await new Promise(r=>server.close(r));
await mkdir(home,{mode:0o700});await mkdir(join(tmp,'ui'));
const app=spawn(resolve(arg.bin),['--host','127.0.0.1','--port',String(port),'--app-name',name,
  '--gateway-prefix','/app/soak','--require-admin','false','--shell','/bin/bash','--cwd',home,
  '--max-sessions',String(count),'--ui-dir',join(tmp,'ui'),'--no-ai'],
  {cwd:tmp,env:{PATH:'/usr/bin:/bin',HOME:home,TMPDIR:tmp,LANG:'C'},stdio:'ignore'});
const done=once(app,'exit').then(()=>true,()=>true);
let stop=false; for(const sig of ['SIGINT','SIGTERM']) process.once(sig,()=>{stop=true;app.kill('SIGTERM');});
const base=`http://127.0.0.1:${port}/app/soak`;
const sessions=[], sockets=new Set(), histories=[], line='Q'.repeat(64);
const stats={rounds:0,reconnects:0,checkedLines:0,wireBytes:0,peakRssKiB:0,peakReplayBytes:0,rssFirstKiB:null,rssLastKiB:null};
const histogram=Array(33).fill(0); // finite memory even in 72h mode; p95 is an upper bound, not an interpolated value
const now=()=>performance.now();
const sleepUntil=async(fn,why,timeout=12_000)=>{
  const start=now();
  while(!stop && app.exitCode===null && app.signalCode===null) {
    const result=await fn(); if(result) return result;
    if(now()-start>=timeout) break;
    await sleep(15);
  }
  throw Error('timed out/stopped: '+why);
};
async function api(route,method='GET'){
  const res=await fetch(base+'/api/'+route,{method,signal:AbortSignal.timeout(3000),redirect:'error'});
  assert.equal(res.ok,true,`HTTP ${res.status} @ ${route}`);
  const body=await res.json();assert.equal(body.ok,true);return body.data;
}
function checkHealth(h){assert.equal(h.app,name,'listener is not our disposable server');assert.equal(h.pid,app.pid);}
function open(sid='') {
  const url=base.replace('http:','ws:')+'/api/ws?cols=110&rows=30&shell_only=true'+(sid?'&sid='+encodeURIComponent(sid):'');
  const ws=new WebSocket(url); ws.binaryType='arraybuffer';
  const s={ws,ready:null,err:null,tail:'',recent:[],round:null,closed:false}; sockets.add(s);
  ws.onerror=()=>{s.err=Error('fixture websocket error');};
  ws.onclose=()=>{s.closed=true;sockets.delete(s);};
  ws.onmessage=({data})=>{
    try {
      const buf=Buffer.from(data);stats.wireBytes+=buf.length;
      if(buf[0]===3){s.ready=JSON.parse(buf.subarray(1).toString());return;}
      if(buf[0]===2||buf[0]===4) throw Error('terminal closed or refused the test session');
      if(buf[0]!==1)return;
      const chunks=(s.tail+buf.subarray(1).toString('latin1')).split('\n');
      s.tail=chunks.pop(); assert.ok(s.tail.length<32768,'unbounded fixture line');
      for(let l of chunks){
        l=l.replace(/\r$/,'');
        if(l.startsWith('WT-END-')){s.recent.push(l);if(s.recent.length>4)s.recent.shift();}
        const r=s.round;if(!r||r.finished)continue;
        if(!r.began){if(l===`WT-BEGIN-${r.nonce}`)r.began=true;continue;}
        if(l===`WT-END-${r.nonce}`){assert.equal(r.n,rows,'missing lines');r.finished=true;continue;}
        assert.equal(l,`${r.nonce}:${r.n+1}:${line}`,'missing, replayed or cross-session line');
        r.n++;
      }
    } catch(e){s.err=e;}
  };
  return s;
}
async function wait(s,fn,why){return sleepUntil(()=>{if(s.err)throw s.err; if(s.closed)throw Error('socket closed: '+why);return fn();},why);}
async function connect(idx,last='') {
  const old=sessions[idx], s=open(old?.ready.sid);
  await wait(s,()=>s.ready,'ready');
  assert.equal(s.ready.appName,name);
  if(old) {
    assert.equal(s.ready.sid,old.ready.sid);assert.equal(s.ready.pid,old.ready.pid);
    await wait(s,()=>s.recent.includes('WT-END-'+last),'previous result replayed');
    stats.reconnects++;
  }
  sessions[idx]=s;
}
async function measure(s,nonce){
  const r={nonce,n:0,began:false,finished:false}; s.round=r;
  // The literal beginning/end test markers are not present as a complete line
  // in the typed command. A terminal echo cannot satisfy result assertions.
  const command=`stty -echo; printf '\\nWT-BEGIN-%s\\n' '${nonce}'; awk 'BEGIN{for(i=1;i<=${rows};i++)print "${nonce}:" i ":${line}"}'; printf 'WT-END-%s\\n' '${nonce}'\r`;
  const t=now();s.ws.send(Buffer.concat([Buffer.of(1),Buffer.from(command)]));
  await wait(s,()=>r.finished,'output finished');const ms=Math.max(1,Math.ceil(now()-t));
  histogram[Math.min(histogram.length-1,Math.ceil(Math.log2(ms)))]++;
  stats.checkedLines+=r.n;
}
let start=0;
try {
  await sleepUntil(async()=>{try {checkHealth(await api('healthz'));return true;}catch{return false;}},'health');
  for(let i=0;i<count;i++)await connect(i);
  assert.equal(new Set(sessions.map(s=>s.ready.pid)).size,count,'independent PTYs');
  start=now();let reported=start;
  while(!stop && (stats.rounds<2 || now()-start<seconds*1000)){
    if(stats.rounds && (stats.rounds===1 || stats.rounds%4===0)){
      const i=stats.reconnects%count, old=sessions[i];
      old.ws.close();await sleepUntil(()=>old.closed,'disconnect');await connect(i,histories[i]);
    }
    await Promise.all(sessions.map((s,i)=>{histories[i]='s'+i+'r'+stats.rounds;return measure(s,histories[i]);}));
    const h=await api('healthz');checkHealth(h);
    assert.equal(h.sessions,count);assert.equal(h.clients,count);
    assert.ok(h.replayBytes>0 && h.replayBytes<=count*4*1024*1024,'bounded replay storage');
    assert.ok(h.rssKb>0 && h.rssKb<=rssCap*1024,'server RSS exceeds configured bound');
    stats.peakRssKiB=Math.max(stats.peakRssKiB,h.rssKb);stats.peakReplayBytes=Math.max(stats.peakReplayBytes,h.replayBytes);
    if(stats.rssFirstKiB===null) stats.rssFirstKiB=h.rssKb;stats.rssLastKiB=h.rssKb;
    stats.rounds++;
    if(now()-reported>=60_000){console.error(`soak active: ${Math.round((now()-start)/1000)}s, ${stats.rounds} rounds, ${h.rssKb} KiB RSS`);reported=now();}
    if(now()-start<seconds*1000)await sleep(Math.min(interval*1000,seconds*1000-(now()-start)));
  }
  assert.ok(!stop && stats.reconnects>0 && now()-start>=seconds*1000,'full requested duration not reached');
  for(const s of sessions){s.ws.close();await api('sessions/'+encodeURIComponent(s.ready.sid),'DELETE');}
  await sleepUntil(async()=>{const h=await api('healthz');checkHealth(h);return h.clients===0&&h.sessions===0&&h.replayBytes===0;},'cleanup');
  const total=histogram.reduce((a,b)=>a+b,0);let n=0;
  const idx=histogram.findIndex(v=>(n+=v)>=Math.ceil(total*.95));
  const report={schema:1,requestedSeconds:seconds,elapsedSeconds:Math.round((now()-start)/1000),sessions:count,rowsPerRound:rows,
    ...stats,roundP95UpperMs:2**idx,rssLimitMiB:rssCap,cleaned:true};
  console.log(JSON.stringify(report,null,2));
  if(arg.json)await writeFile(arg.json,JSON.stringify(report,null,2)+'\n',{mode:0o600,flag:'wx'});
} finally {
  for(const s of sockets)try{s.ws.close();}catch{}
  app.kill('SIGTERM');
  if(!await Promise.race([done,sleep(3000,false,{ref:false})])){app.kill('SIGKILL');await done;}
  await rm(tmp,{recursive:true,force:true});
}
