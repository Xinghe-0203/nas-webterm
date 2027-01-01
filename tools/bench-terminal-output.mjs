#!/usr/bin/env node
/**
 * Measure only the frontend's binary queue, not network/xterm parsing or rendering.
 * Run with Node 24, npm --prefix web ci, from a clone containing the baseline tag:
 *   node tools/bench-terminal-output.mjs v1.3.8
 * No server, user terminal, network, checkout switch or working-tree edit.
 */
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import assert from 'node:assert/strict';
const root = fileURLToPath(new URL('../', import.meta.url));
const web = path.join(root, 'web');
const { build } = createRequire(path.join(web, 'package.json'))('esbuild');
const ref = process.argv[2] ?? 'v1.3.8';
if (!/^[\da-z][\w./-]*$/i.test(ref)) throw Error('Expected a local git tag/commit/branch');
const old = execFileSync('git', ['show', ref + ':web/src/terminal.ts'], {cwd:root, encoding:'utf8'});
const dir = await mkdtemp(path.join(os.tmpdir(), 'nwt-queue-bench-'));
const round = (Session) => {
  const frame = new Uint8Array(65537).subarray(1); // real server: 64 KiB + protocol byte
  const tiny = new Uint8Array(33).subarray(1);
  const s = new Session({base:'./'});
  let t = performance.now();
  for (let i=0;i<100;i++) {
    for (let j=0;j<64;j++) s.pushOutput(frame);
    s.release();
  }
  const replay = performance.now() - t;
  let callback, consumed=0;
  // Hold the previous parser callback while the next packet arrives. This tests
  // ownership and backpressure without folding xterm CPU / paint into queue time.
  s.term = {write(data, cb) { consumed += data.byteLength; callback = cb; }};
  t = performance.now();
  s.pushOutput(tiny);
  for (let i=0;i<6000;i++) { s.pushOutput(tiny); callback(); }
  callback();
  assert.equal(consumed, 6001 * tiny.length);
  return [replay, performance.now()-t];
};
try {
  globalThis.self = globalThis; globalThis.window = globalThis;
  const classes = {};
  for (const key of ['before', 'after']) {
    const result = await build({
      entryPoints:[path.join(web,'src/terminal.ts')], bundle:true, platform:'node',
      format:'esm', write:false, loader:{'.css':'empty'},
      plugins:key==='before' ? [{name:'baseline-terminal', setup(b) {
        b.onLoad({filter:/[/\\]src[/\\]terminal\.ts$/}, () => ({
          contents:old, loader:'ts', resolveDir:path.join(web, 'src'),
        }));
      }}] : [],
    });
    const file = path.join(dir,key+'.mjs');
    await writeFile(file, result.outputFiles[0].contents);
    classes[key] = (await import(pathToFileURL(file).href)).TerminalSession;
  }
  const samples = {before:[], after:[]};
  for (let i=0;i<7;i++) for (const key of (i%2 ? ['after','before'] : ['before','after'])) {
    const ms = round(classes[key]);
    if (i>=2) samples[key].push(ms); // discard warmup; alternate order
  }
  const median = (arr, i) => arr.map(r=>r[i]).sort((a,b)=>a-b)[arr.length>>1];
  console.log(JSON.stringify({baseline:ref, node:process.version, unit:'milliseconds',
    scope:'Queue only; excludes WebSocket, xterm parsing and screen paint',
    workloads:['100 × 4 MiB replay enqueue', '6000 × 32-byte frames with busy parser'],
    median:Object.fromEntries(Object.entries(samples).map(([k,v])=>[k,[median(v,0),median(v,1)]])), samples
  },null,2));
} finally { await rm(dir,{recursive:true,force:true}); }
