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
  let cfg: Record<string,unknown> = {...old};
  const calls:{path:string;body:Record<string,unknown>}[]=[];
  let limitedProbe = false;
  globalThis.fetch=async(url,opts)=>{
    const path=String(url);
    if(opts?.method==='POST'){
      const body=JSON.parse(String(opts.body)); calls.push({path,body});
      if(path.endsWith('/config')){const {apiKey:_, ...fields}=body;cfg={...cfg,...fields};}
      const probe = path.endsWith('/test') && limitedProbe;
      return Response.json({ok:true,data:{model:body.model,latencyMs:1,limited:probe,
        warning:probe?'未返回可见正文；尚未验证完整正文或工具调用。':''}});
    }
    return Response.json({ok:true,data:path.endsWith('/config')?cfg:{text:''}});
  };
  const bridge=new AiBridgeImpl({base:'/',getSid:()=>'s',sendRaw(){},onBlocked(){},onState(){}});
  await bridge.init(); bridge.openSettings();
  await wait(()=>input('model').value===old.model);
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
  $('save').click(); await wait(()=>calls.length===3);
  const native=calls[2].body;
  assert(native.protocol==='anthropic' && native.model==='fixture-arbitrary-model' && native.apiKey==='native-fixture-key'
    && !('temperature' in native) && !('reasoningEffort' in native),'native save sent wrong fields');
  await wait(()=>!(document.getElementById('ai-settings-dialog') as HTMLDialogElement).open);
  bridge.openSettings(); await wait(()=>input('key').value==='' && select.value==='anthropic' && input('base').value===native.baseUrl);
  change('openai'); assert(input('base').value===native.baseUrl && !input('effort').disabled,'switch overwrote custom URL or lost OpenAI controls');
  input('model').value='claude-name-through-compatible-gateway'; input('model').dispatchEvent(new Event('input'));
  assert(select.value==='openai','a model name changed the selected protocol');
  bridge.closeSettings();
}
