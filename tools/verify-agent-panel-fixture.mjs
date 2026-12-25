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
const root = fileURLToPath(new URL('../',import.meta.url));
const lab = await mkdtemp(join(tmpdir(),'nas-agent-ui-'));
let child, stopped, ws;
try {
  const profile=join(lab,'profile'); await mkdir(profile);
  esbuild.buildSync({entryPoints:[resolve(root,'web/tests/agent-panel.browser.ts')],bundle:true,
    loader:{'.css':'empty','.html':'text'},outfile:join(lab,'panel.js')});
  const page = join(lab,'index.html');
  await writeFile(page,'<!doctype html><body><script src="./panel.js"></script></body>');
  child=spawn(process.env.CHROME_BIN || 'chromium',[
    '--headless','--disable-gpu','--disable-dev-shm-usage','--disable-background-networking','--disable-extensions',
    '--no-sandbox','--remote-debugging-address=127.0.0.1','--remote-debugging-port=0',
    '--user-data-dir='+profile,pathToFileURL(page).href],{stdio:['ignore','ignore','pipe']});
  let stderr=''; child.stderr.on('data',x=>{stderr=(stderr+x).slice(-700);});
  stopped=new Promise(r=>{child.once('error',r); child.once('exit',r);});
  let port, target;
  for(let i=0;i<100 && !target;i++) {
    if(child.exitCode!==null) throw Error('Chromium exited: '+stderr);
    if(!port) port=await readFile(join(profile,'DevToolsActivePort'),'utf8').then(x=>Number(x.split('\n')[0])).catch(()=>0);
    if(port) {
      const tabs=await fetch('http://127.0.0.1:'+port+'/json/list').then(r=>r.json()).catch(()=>[]);
      target=tabs.find(t=>t.url===pathToFileURL(page).href);
    }
    if(!target) await sleep(100);
  }
  assert.ok(target,'fixture page missing in Chromium: '+stderr);
  ws=new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((r,j)=>{ws.onopen=r;ws.onerror=j;});
  let seq=0, result; const messages=new Map();
  ws.onmessage=e=>{const data=JSON.parse(e.data); const cb=messages.get(data.id); if(cb){messages.delete(data.id);cb(data);}};
  for(let i=0;i<60 && !result;i++) {
    const id=++seq; const response=new Promise(r=>messages.set(id,r));
    ws.send(JSON.stringify({id,method:'Runtime.evaluate',params:{expression:'document.body?.dataset.result',returnByValue:true}}));
    const data=await Promise.race([response,sleep(2000,undefined,{ref:false}).then(()=>{throw Error('CDP timed out');})]);
    result=data.result?.result?.value; if(!result) await sleep(100);
  }
  assert.equal(result,'PASS');
  console.log('PASS Chromium: approval, execution receipt, late ACK, result, inert DSML fallback; OpenAI/Anthropic settings and credential scoping');
} finally {
  ws?.close();
  if(child && child.exitCode===null) child.kill('SIGKILL');
  if(stopped) await stopped;
  await rm(lab,{recursive:true,force:true,maxRetries:4,retryDelay:75});
}
