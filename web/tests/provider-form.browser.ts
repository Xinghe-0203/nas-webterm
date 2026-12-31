// Real settings markup and handlers; all HTTP requests terminate at this fixture.
import { AiBridgeImpl } from '../src/ai/bridge-ai';
import template from '../index.html';
export async function verifyProviderForm(): Promise<void> {
  const markup = new DOMParser().parseFromString(template,'text/html');
  document.body.replaceChildren(...['ai-dock','ai-settings-dialog'].map(id=>markup.getElementById(id)!));
  const $ = <T extends HTMLElement>(id:string)=>document.getElementById('ai-cfg-'+id) as T;
  const input = (name:string)=>$<HTMLInputElement>(name);
  const assert=(ok:unknown,msg:string)=>{if(!ok)throw new Error(msg);};
  const wait=async(ok:()=>boolean)=>{for(let i=0;i<100;i++){if(ok())return;await new Promise(r=>setTimeout(r,3));}throw Error('form did not settle');};
  const old={enabled:true,hasKey:true,keyMask:'fixture-***',baseUrl:'https://api.deepseek.com',
    model:'deepseek-flash',temperature:0.2,maxTokens:2048,includeContext:true,stream:true,
    contextWindow:100000,memoryEnabled:false,reasoningEffort:'high'};
  let cfg: Record<string,unknown> = {...old, readOnly:false};
  const calls:{path:string;body:Record<string,unknown>}[]=[];
  let limitedProbe = false, failRead = false, memoryText = '';
  let beforeWrite: Promise<void> | undefined, beforeProbe: Promise<void> | undefined;
  let stallProbe: false | 'headers' | 'body' = false;
  globalThis.fetch=async(url,opts)=>{
    const path=String(url);
    if(opts?.method==='POST'){
      const body=JSON.parse(String(opts.body)); calls.push({path,body});
      if(path.endsWith('/config')){
        if (beforeWrite) await beforeWrite;
        const {apiKey, ...fields}=body; cfg={...cfg,...fields,...(apiKey==='-'?{hasKey:false}:{})};
        return Response.json({ok:true,data:cfg});
      }
      if(path.endsWith('/memory')){memoryText=body.text;return Response.json({ok:true});}
      if(stallProbe==='headers') return new Promise<Response>((_resolve,reject)=>{
        opts?.signal?.addEventListener('abort',()=>reject(opts.signal!.reason),{once:true});
      });
      if(stallProbe==='body') return new Response(new ReadableStream({start(controller){
        opts?.signal?.addEventListener('abort',()=>controller.error(opts.signal!.reason),{once:true});
      }}), {headers:{'Content-Type':'application/json'}});
      if (beforeProbe) await beforeProbe;
      const probe = path.endsWith('/test') && limitedProbe;
      return Response.json({ok:true,data:{model:body.model,latencyMs:1,limited:probe,
        warning:probe?'未返回可见正文；尚未验证完整正文或工具调用。':''}});
    }
    if (path.endsWith('/audit')) return Response.json({ok:true,data:{persistent:true,events:[
      {at:1000000,action:'approved',step:1,output:'private-raw-fixture',exitCode:0}] }});
    if (failRead && path.endsWith('/config')) return new Response(null,{status:503});
    return Response.json({ok:true,data:path.endsWith('/config')?cfg:{text:memoryText}});
  };
  const bridge=new AiBridgeImpl({base:'/',getSid:()=>'s',sendRaw(){},onBlocked(){},onState(){}});
  await bridge.init(); bridge.openSettings();
  await wait(()=>input('model').value===old.model);
  assert(input('readonly').checked===false&&!input('readonly').disabled,'writable policy not represented');
  input('readonly').checked = true;
  document.getElementById('ai-audit-refresh')!.click();
  await wait(()=>document.querySelector('#ai-audit-list li')!==null);
  assert(document.getElementById('ai-audit-list')?.textContent?.includes('已批准') &&
    !document.body.textContent?.includes('private-raw-fixture'), 'audit rendered fields outside metadata schema');
  const select=$<HTMLSelectElement>('protocol');
  assert(select.value==='openai','existing config did not default to OpenAI');
  const change=(to:string)=>{select.value=to;select.dispatchEvent(new Event('change',{bubbles:true}));};
  input('key').value='unsaved-other-scope-fixture'; change('anthropic');
  assert(input('key').value==='' && input('base').value==='https://api.anthropic.com','should clear credential and suggest official native endpoint');
  assert($('openai-params').hidden&&input('effort').disabled&&input('temp').disabled,'unsupported native controls visible');
  input('model').value='fixture-arbitrary-model'; $('test').click(); await wait(()=>!!$('status').textContent);
  assert(calls.length===0 && $('status').textContent?.includes('重新填写'),'silently reused old key');
  input('base').value='https://gateway.invalid/team/v1/messages'; input('key').value='native-fixture-key';
  $('test').click(); await wait(()=>calls.length===1 && $('status').textContent!.includes('连接成功'));
  assert(calls[0].body.protocol==='anthropic' && calls[0].body.baseUrl===input('base').value,'test protocol or custom endpoint incorrect');
  limitedProbe = true;
  $('test').click(); await wait(()=>calls.length===2 && $('status').classList.contains('warn'));
  assert($('status').textContent?.includes('接口已响应') && $('status').textContent?.includes('尚未验证完整正文或工具调用')
    && !$('status').textContent?.includes('连接成功') && !$('status').classList.contains('ok'),'limited probe incorrectly claimed full connection success');
  limitedProbe = false;
  input('model').dispatchEvent(new Event('input',{bubbles:true}));
  assert(!$('status').textContent,'completed probe status persisted after editing a different configuration');
  $('save').click(); await wait(()=>calls.length===3);
  const native=calls[2].body;
  assert(native.readOnly===true && native.protocol==='anthropic' && native.model==='fixture-arbitrary-model' && native.apiKey==='native-fixture-key'
    && !('temperature' in native) && !('reasoningEffort' in native),'native save sent wrong fields');
  await wait(()=>!(document.getElementById('ai-settings-dialog') as HTMLDialogElement).open);
  bridge.openSettings(); await wait(()=>!document.querySelector<HTMLElement>('.ai-form')!.inert && input('key').value==='' && select.value==='anthropic' && input('base').value===native.baseUrl);
  change('openai'); assert(input('base').value===native.baseUrl && !input('effort').disabled,'switch overwrote custom URL or lost OpenAI controls');
  input('model').value='claude-name-through-compatible-gateway'; input('model').dispatchEvent(new Event('input'));
  assert(select.value==='openai','a model name changed the selected protocol');
  // An old transfer cannot send new memory text, close a reopened form, or
  // permit clearing/saving cached values while the current snapshot is loading.
  change('anthropic');
  const mem=$<HTMLTextAreaElement>('memory-text');
  await wait(()=>!mem.disabled);
  input('model').value='saved-on-click'; mem.value='memory-at-submit';
  let release!:()=>void;
  beforeWrite=new Promise(resolve=>{release=resolve;});
  const dialog=document.getElementById('ai-settings-dialog') as HTMLDialogElement;
  const form=document.getElementById('ai-settings-form') as HTMLFormElement;
  const locked=()=>form.querySelector<HTMLElement>('.ai-form')!.inert;
  const prev=calls.length;
  $('save').click(); await wait(()=>calls.length===prev+1);
  bridge.closeSettings(); bridge.openSettings();
  assert(locked(),'reopened editor did not wait for pending write');
  form.requestSubmit(); $('clear-key').click(); $('test').click();
  assert(calls.length===prev+1,'stale form issued a second write or probe');
  release(); beforeWrite=undefined;
  await wait(()=>dialog.open && !locked() && !mem.disabled);
  assert(memoryText==='memory-at-submit' && mem.value===memoryText && input('model').value==='saved-on-click',
    'reopen lost submitted memory, closed itself, or used a stale configuration');

  // Clearing a credential is not a form-wide reset.
  mem.value='unsaved-memory'; input('model').value='unsaved-model';
  $('clear-key').click(); await wait(()=>!locked() && $('clear-key').hidden);
  assert(mem.value==='unsaved-memory' && input('model').value==='unsaved-model','clearing key erased unrelated edits');

  beforeProbe=new Promise(r=>{release=r;});
  $('test').click(); await wait(()=>$('status').textContent!.includes('正在测试'));
  input('model').value='new-model'; input('model').dispatchEvent(new Event('input',{bubbles:true}));
  release(); beforeProbe=undefined; await new Promise(r=>setTimeout(r,0));
  assert(!$('status').textContent?.includes('成功')&&!input('test').disabled,'old probe vouched for an untested model');

  // A probe for the previous selected protocol is stale even on a
  // change-only notification (e.g. compatibility/mobile select handling).
  input('key').value='only-fixture-secret'; $('test').click();
  await wait(()=>$('status').textContent!.includes('连接成功'));
  change('openai');
  assert(!$('status').textContent,'protocol change retained previous probe result');

  // Bound a gateway that never responds, without waiting 30 real seconds.
  const nativeTimer=window.setTimeout;
  window.setTimeout=((fn:TimerHandler,delay?:number,...args:unknown[]) =>
    nativeTimer(fn,delay===30_000?5:delay,...args)) as typeof window.setTimeout;
  try {
    for (const phase of ['headers','body'] as const) {
      stallProbe=phase;
      $('test').click();
      await wait(()=>$('status').textContent!.includes('连接测试超时'));
      assert(!input('test').disabled && $('status').classList.contains('err'),
        `probe stalled at ${phase} did not time out or allow retry`);
    }
  } finally {
    stallProbe=false;
    window.setTimeout=nativeTimer;
  }

  bridge.closeSettings(); failRead=true; bridge.openSettings();
  await wait(()=>!!$('status').textContent?.includes('无法读取'));
  const failedCount=calls.length;
  form.requestSubmit(); $('clear-key').click(); $('test').click();
  assert(locked() && calls.length===failedCount,'failed config load allowed overwriting with cached data');
  bridge.closeSettings();
}
