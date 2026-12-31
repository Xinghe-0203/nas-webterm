// Bundle with the checkout's Vite/esbuild dependency before running with node --test.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AgentRunner } from '../src/ai/agent';
import type { AiPanel } from '../src/ai/panel';

type Request = { path: string; payload: Record<string, unknown> };
const fakePanel = (): AiPanel => new Proxy({}, { get: () => () => {} }) as AiPanel;
const sse = (id: string, content: string) => new Response(content, {
  headers: { 'Content-Type': 'text/event-stream', 'x-run-id': id },
});
const done = 'id: 1\ndata: {"type":"done","text":""}\n\n';
const make = () => new AgentRunner({ base: 'http://127.0.0.1/app/', getSid: () => 'test-session', panel: fakePanel() });
function wire(fn: (record: Request, init?: RequestInit) => Promise<Response>) {
  const oldFetch = globalThis.fetch;
  const oldLocation = Object.getOwnPropertyDescriptor(globalThis, 'location');
  Object.defineProperty(globalThis, 'location', { configurable: true, value: new URL('http://127.0.0.1/app/') });
  const oldWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
  Object.defineProperty(globalThis, 'window', { configurable: true, value: globalThis });
  globalThis.fetch = async (input, init) => fn({
    path: new URL(String(input)).pathname,
    payload: init?.body ? JSON.parse(String(init.body)) : {},
  }, init);
  return () => {
    globalThis.fetch = oldFetch;
    if (oldLocation) Object.defineProperty(globalThis, 'location', oldLocation);
    else Reflect.deleteProperty(globalThis, 'location');
    if (oldWindow) Object.defineProperty(globalThis, 'window', oldWindow);
    else Reflect.deleteProperty(globalThis, 'window');
  };
}

test('stop is bound to the pending request before the initial headers arrive', async () => {
  const calls: Request[] = [];
  const restore = wire(async (call, init) => {
    calls.push(call);
    if (call.path.endsWith('/decide')) return new Response(null, { status: 204 });
    return new Promise((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true });
    });
  });
  try {
    const runner = make();
    const run = runner.run('local fixture');
    runner.stop();
    await run;
    assert.equal(calls[0].path, '/app/api/ai/agent');
    assert.deepEqual(calls[1], {
      path: '/app/api/ai/agent/decide',
      payload: { decision: 'stop', sid: 'test-session', requestId: calls[0].payload.requestId },
    });
    assert.ok(calls[0].payload.requestId);
    assert.equal(runner.isBusy, false);
  } finally { restore(); }
});

test('lost initial headers look up the same request ID; a lost stream resumes from its last complete event', async () => {
  const calls: Request[] = [];
  const restore = wire(async (call) => {
    calls.push(call);
    if (calls.length === 1) throw new TypeError('local initial transport interruption');
    if (calls.length === 2) return sse('fixture-run', 'id: 1\ndata: {not-json}\n\n');
    return sse('fixture-run', done);
  });
  try {
    const runner = make();
    await runner.run('local fixture');
    assert.deepEqual(calls.map((call) => call.path), [
      '/app/api/ai/agent', '/app/api/ai/agent/resume', '/app/api/ai/agent/resume',
    ]);
    const requestId = calls[0].payload.requestId;
    assert.ok(requestId);
    assert.equal(calls[1].payload.requestId, requestId);
    assert.deepEqual(calls[2].payload, {
      sid: 'test-session', runId: 'fixture-run', requestId, afterSeq: 0,
    });
    assert.equal(runner.isBusy, false);
  } finally { restore(); }
});

test('forgetting an active conversation stops it and ignores buffered output', async () => {
  const calls: Request[] = [], received: string[] = [];
  let ready!: () => void;
  const first = new Promise<void>((resolve) => { ready = resolve; });
  const encoder = new TextEncoder();
  let stream!: ReadableStreamDefaultController<Uint8Array>;
  const body = new ReadableStream<Uint8Array>({ start(controller) { stream = controller; } });
  const panel = new Proxy(fakePanel(), { get(obj, key) {
    if (key === 'appendMarkdown') return (delta: string) => { received.push(delta); ready(); };
    return Reflect.get(obj, key);
  }});
  const restore = wire(async (call) => {
    calls.push(call);
    if (call.path.endsWith('/decide')) return new Response(null, { status: 204 });
    return new Response(body, { headers: { 'x-run-id': 'original', 'x-conversation-id': 'deleted' } });
  });
  try {
    const runner = new AgentRunner({ base: 'http://127.0.0.1/app/', getSid: () => 'test-session', panel });
    const run = runner.run('local fixture');
    stream.enqueue(encoder.encode('id: 1\ndata: {"type":"md","text":"before delete"}\n\n'));
    await first;
    runner.forgetConversation();
    stream.enqueue(encoder.encode('id: 2\ndata: {"type":"md","text":"late text"}\n\nid: 3\ndata: {"type":"done"}\n\n'));
    stream.close();
    await run;
    assert.deepEqual(received, ['before delete']);
    assert.deepEqual(calls[1], { path: '/app/api/ai/agent/decide', payload: { runId: 'original', decision: 'stop' } });
    assert.equal(runner.conversationId, '');
    assert.equal(runner.isBusy, false);
  } finally { restore(); }
});

test('a failed resume closes pending approval UI without sending a decision', async () => {
  const calls: Request[] = [];
  let closed = 0, dismiss!: (answer: null) => void;
  const pending = new Promise<null>((resolve) => { dismiss = resolve; });
  const panel = new Proxy(fakePanel(), { get(obj, key) {
    if (key === 'addCommand') return () => ({ view: { markDone() { closed++; dismiss(null); } }, answer: pending });
    return Reflect.get(obj, key);
  }});
  const restore = wire(async (call) => {
    calls.push(call);
    return calls.length === 1
      ? sse('original', 'id: 1\ndata: {"type":"command","step":1,"runId":"original","needsApproval":true}\n\n')
      : new Response(null, { status: 404 });
  });
  try {
    const runner = new AgentRunner({ base: 'http://127.0.0.1/app/', getSid: () => 'test-session', panel });
    await runner.run('local fixture');
    assert.equal(closed, 1);
    assert.equal(runner.isBusy, false);
    assert.deepEqual(calls.map(c => c.path), ['/app/api/ai/agent', '/app/api/ai/agent/resume']);
  } finally { restore(); }
});

test('fragmented CRLF stream: data before id, multiline JSON, duplicate replay and error then done', async () => {
  const seen: string[] = [], notices: string[] = [], finals: string[] = [];
  const panel = new Proxy(fakePanel(), { get(obj, key) {
    if (key === 'appendMarkdown') return (s: string) => seen.push(s);
    if (key === 'addNotice') return (s: string) => notices.push(s);
    if (key === 'finish') return (s: string) => finals.push(s);
    return Reflect.get(obj, key);
  }});
  const raw = ': heartbeat\r\n\r\ndata: {\r\ndata: "type":"md","text":"开始"}\r\nid: 1\r\n\r\n'
    + 'data: {"type":"md","text":"重复"}\r\nid: 1\r\n\r\n'
    + 'data: {"type":"error","error":"上游拒绝了请求"}\r\nid: 2\r\n\r\n'
    + 'id: 3\r\ndata: {"type":"done"}\r\n\r\n';
  let calls = 0;
  const restore = wire(async () => {
    calls++;
    return new Response(new ReadableStream({start(c) {
      for (const byte of new TextEncoder().encode(raw)) c.enqueue(Uint8Array.of(byte));
      c.close();
    }}), {headers: {'Content-Type': 'text/event-stream', 'x-run-id': 'r'}});
  });
  try {
    await new AgentRunner({base: 'http://127.0.0.1/', getSid: () => 's', panel}).run('test');
    assert.equal(calls, 1); assert.deepEqual(seen, ['开始']); assert.deepEqual(finals, ['error']);
    assert.deepEqual(notices, ['上游拒绝了请求']);
  } finally { restore(); }
});

test('DeepSeek raw fallback is not a command, successful reply or subsequent assistant context', async () => {
  const seen: string[] = [], notices: string[] = [], finals: string[] = [], calls: Request[] = [];
  let cards = 0;
  const panel = new Proxy(fakePanel(), { get(obj, key) {
    if (key === 'appendMarkdown') return (s: string) => seen.push(s);
    if (key === 'addNotice') return (s: string) => notices.push(s);
    if (key === 'finish') return (s: string) => finals.push(s);
    if (key === 'addCommand') return () => { cards++; };
    return Reflect.get(obj, key);
  }});
  const markup = '< | DSML | calls>< | DSML | invoke name="execute_command">'
    + '< | DSML | parameter name="command" string="true">printf example</ | DSML | parameter>'
    + '</ | DSML | invoke></ | DSML | calls>';
  const restore = wire(async req => {
    calls.push(req);
    const events = (calls.length === 1 ? [...markup].map(text => ({type:'md',text})) : [])
      .concat({type: 'done', text: ''});
    return sse('run', events.map((ev,i) => 'id: '+(i+1)+'\ndata: '+JSON.stringify(ev)+'\n\n').join(''));
  });
  try {
    const runner = new AgentRunner({base:'http://127.0.0.1/', getSid: () => 's', panel});
    await runner.run('first'); await runner.run('second');
    assert.equal(cards, 0); assert.equal(seen.join(''), ''); assert.deepEqual(finals, ['error','idle']);
    assert.equal(notices.length, 1); assert.match(notices[0], /工具调用文本/);
    assert.deepEqual(calls[1].payload.messages, [{role:'user',content:'first'}]);
    assert.ok(calls.every(call => !call.path.endsWith('/decide')));
  } finally { restore(); }
});

test('replayed skipped event clears a pending approval without creating a decision', async () => {
  const calls: Request[] = [];
  let skipped = 0;
  const panel = new Proxy(fakePanel(), {get(obj,key) {
    if (key === 'addCommand') return () => ({answer:new Promise(() => {}),view:{markDone(){},markSkipped(){skipped++;}}});
    return Reflect.get(obj,key);
  }});
  const restore = wire(async req => {
    calls.push(req);
    if (calls.length === 1) return sse('r', 'id: 1\ndata: {"type":"command","command":"df -h","step":1,"runId":"r","needsApproval":true}\n\n');
    return sse('r','id: 2\ndata: {"type":"skipped","runId":"r","step":1}\n\nid: 3\ndata: {"type":"done"}\n\n');
  });
  try {
    await new AgentRunner({base:'http://127.0.0.1/',getSid:()=>'s',panel}).run('test');
    assert.equal(skipped,1); assert.deepEqual(calls.map(c=>c.path),['/api/ai/agent','/api/ai/agent/resume']);
  } finally { restore(); }
});

test('missing sequence numbers resume without applying later output or moving the cursor', async () => {
  const calls: Request[] = [], seen: string[] = [];
  const panel = new Proxy(fakePanel(), {get(obj,key) {
    return key === 'appendMarkdown' ? (s:string) => seen.push(s) : Reflect.get(obj,key);
  }});
  const frame=(id:number,text:string)=>'id: '+id+'\ndata: '+JSON.stringify({type:'md',text})+'\n\n';
  const restore=wire(async req=>{
    calls.push(req);
    return sse('r',calls.length===1?frame(1,'a')+frame(3,'c'):frame(2,'b')+frame(3,'c')+'id: 4\ndata: {"type":"done"}\n\n');
  });
  try{
    await new AgentRunner({base:'http://127.0.0.1/',getSid:()=>'s',panel}).run('test');
    assert.deepEqual(seen,['a','b','c']); assert.equal(calls[1].payload.afterSeq,1);
  }finally{restore();}
});

// An initial configuration read can be slower than starting a task through a
// newly opened settings dialog. Restoring startup history must not reset its UI.
test('late startup history recovery cannot replace an active task panel', async () => {
  const calls: Request[] = [];
  let historyDraws = 0;
  const panel = new Proxy(fakePanel(), { get(obj, key) {
    if (key === 'renderConversation') return () => { historyDraws++; };
    return Reflect.get(obj, key);
  }});
  let body!: ReadableStreamDefaultController<Uint8Array>;
  let ready!: () => void;
  const started = new Promise<void>(resolve => { ready = resolve; });
  const conv = { id:'fixture-conv', title:'fixture', turns:[], createdAt:0, updatedAt:0 };
  const restore = wire(async req => {
    calls.push(req);
    if(req.path.includes('/history/')) return Response.json({ok:true,data:conv});
    return new Response(new ReadableStream({start(c){body=c;ready();}}),
      {headers:{'Content-Type':'text/event-stream','x-run-id':'r'}});
  });
  try {
    const runner = new AgentRunner({base:'http://127.0.0.1/',getSid:()=>'s',panel});
    runner.openConversation(conv);
    const run=runner.run('test');
    await started;
    await runner.restoreLast();
    assert.equal(calls.length,1);
    assert.equal(historyDraws,1);
    body.enqueue(new TextEncoder().encode(done));
    body.close();
    await run;
  } finally {restore();}
});

for (const phase of ['headers', 'body'] as const) {
  test(`a half-open ${phase} stream resumes the original request after four missed heartbeats`, async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: new Date('2027-01-01T00:00:00Z') });
    const flush = () => new Promise<void>(resolve => setImmediate(resolve));
    const calls: Request[] = [], seen: string[] = [];
    const panel = new Proxy(fakePanel(), { get(obj, key) {
      return key === 'appendMarkdown' ? (v: string) => seen.push(v) : Reflect.get(obj, key);
    }});
    let source: ReadableStreamDefaultController<Uint8Array> | undefined;
    const encode = (text:string) => new TextEncoder().encode(text);
    const restore = wire(async (call, init) => {
      calls.push(call);
      if (calls.length > 1) return sse('run', phase === 'headers' ? done : 'id: 2\ndata: {"type":"done"}\n\n');
      const signal = init!.signal!;
      if (phase === 'headers') return new Promise((_res, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), {once:true});
      });
      return new Response(new ReadableStream({ start(c) {
        source=c;
        c.enqueue(encode('id: 1\ndata: {"type":"md","text":"first"}\n\n'));
        signal.addEventListener('abort', () => c.error(signal.reason), {once:true});
      }}), {headers:{'Content-Type':'text/event-stream','x-run-id':'run'}});
    });
    try {
      const runner = new AgentRunner({base:'http://127.0.0.1/',getSid:()=>'s',panel});
      const run = runner.run('fixture');
      await flush();
      if (phase === 'body') {
        for(let i=0;i<6;i++){
          t.mock.timers.tick(15_000);
          source!.enqueue(encode(': ping\n\n'));
          await flush();
        }
        assert.equal(calls.length,1,'healthy quiet stream reconnected');
      }
      t.mock.timers.tick(60_000); await flush();
      t.mock.timers.tick(600); await flush();
      assert.equal(calls.length,2,'a silent gateway left the panel busy indefinitely');
      await run;
      assert.deepEqual(calls.map(x=>x.path),['/api/ai/agent','/api/ai/agent/resume']);
      assert.equal(calls[1].payload.requestId,calls[0].payload.requestId);
      assert.equal(calls[1].payload.afterSeq,phase==='body'?1:0);
      assert.deepEqual(seen,phase==='body'?['first']:[]);
      assert.equal(runner.isBusy,false);
    } finally { restore(); }
  });
}

test('history requires a matching conversation and an explicit 404; an empty id cannot clear history', async () => {
  const { getConversation, deleteConversation } = await import('../src/ai/history');
  const responses = [new Response('Not Found',{status:404}),Response.json({ok:false},{status:404}),
    Response.json({ok:true,data:{id:'other',turns:[]}}),Response.json({ok:true},{status:503})];
  const calls:Request[]=[];
  const restore=wire(async call=>{calls.push(call);return responses.shift()!;});
  try {
    assert.equal(await getConversation('http://127.0.0.1/','id'),undefined);
    assert.equal(await getConversation('http://127.0.0.1/','id'),null);
    assert.equal(await getConversation('http://127.0.0.1/','id'),undefined);
    assert.equal(await deleteConversation('http://127.0.0.1/','id'),false);
    assert.equal(await deleteConversation('http://127.0.0.1/',''),false);
    assert.equal(calls.length,4);
    assert.ok(calls.every(x=>x.path==='/api/ai/history/id'));
  } finally {restore();}
});

test('fallback history is bounded by count and text size without truncating visible output', async () => {
  const requests:Request[]=[];
  let visible='';
  const panel = new Proxy(fakePanel(),{get(obj,key){
    return key==='appendMarkdown' ? (delta:string)=>{visible+=delta;} : Reflect.get(obj,key);
  }});
  const huge = 'x'.repeat(9000)+'😀';
  const restore=wire(async call=>{
    requests.push(call);
    return sse('r','id: 1\ndata: '+JSON.stringify({type:'md',text:huge})+'\n\nid: 2\ndata: {"type":"done"}\n\n');
  });
  try{
    const runner=new AgentRunner({base:'http://127.0.0.1/',getSid:()=>'s',panel});
    for(let i=0;i<14;i++)await runner.run('question #'+i);
    assert.equal(visible,huge.repeat(14));
    const sent=requests.at(-1)!.payload.messages as {content:string}[];
    assert.equal(sent.length,12);
    assert.ok(sent.every(m=>m.content.length<=8192));
    assert.ok(sent.at(-1)!.content.endsWith('😀'));
  }finally{restore();}
});
