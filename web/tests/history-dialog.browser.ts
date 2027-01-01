// Real history dialog, composer and runner; only the responses and their order are fixtures.
import { AiBridgeImpl } from '../src/ai/bridge-ai';
import template from '../index.html';

export async function verifyHistoryDialog(): Promise<void> {
  const markup = new DOMParser().parseFromString(template, 'text/html');
  document.body.replaceChildren(...['ai-launcher', 'ai-dock', 'ai-history-dialog'].map(id => markup.getElementById(id)!));
  const $ = (id: string) => document.getElementById(id)!;
  const assert = (ok:unknown,msg:string) => { if (!ok) throw Error(msg); };
  const tick = () => new Promise<void>(r => setTimeout(r,0));
  const wait = async (f:()=>boolean) => {
    for(let i=0;i<100;i++){if(f())return; await tick();} throw Error('history fixture did not settle');
  };
  const requests: {conversationId:string, messages:unknown[]}[]=[];
  let staleReads=0;
  let clears=0, stops=0, finishClear!: (r:Response)=>void;
  let stream!: ReadableStreamDefaultController<Uint8Array>;
  const config = {enabled:true,hasKey:true,model:'fixture'};
  globalThis.fetch=async(url,init)=>{
    const path=String(url);
    if(path.endsWith('/config'))return Response.json({ok:true,data:config});
    if(path.endsWith('/history') && init?.method==='DELETE'){
      clears++;
      return new Promise(resolve=>{finishClear=resolve;});
    }
    if(path.endsWith('/history/old')) {
      staleReads++;
      return Response.json({ok:true,data:{id:'old',title:'历史',createdAt:1,updatedAt:2,turns:[{user:'以前的问题',assistant:'以前的回答',at:2,blocks:[]}]}});
    }
    if(path.endsWith('/history'))return Response.json({ok:true,data:{items:[{id:'old',title:'历史',createdAt:1,updatedAt:2,turns:1,preview:'以前的回答'}]}});
    if(path.endsWith('/decide')){stops++;return Response.json({ok:true});}
    if(path.endsWith('/agent')) { requests.push(JSON.parse(String(init?.body)));return new Response(new ReadableStream({start(c){stream=c;}}),
      {headers:{'Content-Type':'text/event-stream','x-run-id':'new-run','x-conversation-id':'new-conversation'}}); }
    return new Response(null,{status:404});
  };
  localStorage.setItem('nas-webterm.aiConversation','old');
  const bridge = new AiBridgeImpl({base:'/',getSid:()=>'fixture',sendRaw(){},onBlocked(){},onState(){}});
  await bridge.init(); $('ai-launcher').click();
  assert(staleReads===0 && !document.querySelector('.ai-msg-user'), 'launcher silently reopened saved history');
  $('ai-panel-history').click();
  await wait(()=>!!document.querySelector('.ai-history-open'));
  document.querySelector<HTMLButtonElement>('.ai-history-open')!.click();
  await wait(()=>!!document.querySelector('.ai-msg-user'));
  assert(staleReads===1 && $('ai-dock').textContent?.includes('以前的问题'),'explicit history selection failed');
  const input = document.querySelector<HTMLTextAreaElement>('.ai-input')!;
  input.value='未发送';
  $('ai-panel-close').click(); $('ai-launcher').click();
  assert(input.value==='未发送' && $('ai-dock').textContent?.includes('以前的问题'),'a draft lost its context');
  input.value='';
  $('ai-panel-close').click(); $('ai-launcher').click();
  assert(!document.querySelector('.ai-msg-user'),'idle reopen carried previous context');
  bridge.openHistory();
  const clear=$('ai-history-clear') as HTMLButtonElement;
  clear.click(); $('ai-history-close').click(); bridge.openHistory(); clear.click();
  assert(clears===0,'a confirmation from a dismissed dialog cleared unrelated history');
  clear.click(); await wait(()=>clears===1);
  clear.click(); clear.click(); await tick();
  assert(clears===1,'one pending clear triggered another destructive request');
  $('ai-history-close').click();
  $('ai-panel-new').click();
  input.value='新任务';document.querySelector<HTMLButtonElement>('.ai-send')!.click();
  await wait(()=>!!stream);
  assert(requests[0].conversationId==='' && !requests[0].messages.length,'blank launcher reused old server history');
  $('ai-panel-close').click(); $('ai-launcher').click();
  assert($('ai-dock').textContent?.includes('新任务'),'reopening an active task reset its UI');
  $('ai-panel-close').click();
  finishClear(Response.json({ok:true}));
  await tick(); await tick();
  assert(stops===0 && $('ai-dock').dataset.busy==='1','an old clear acknowledgment stopped a new live task');
  stream.enqueue(new TextEncoder().encode('id: 1\ndata: {"type":"md","text":"新回复"}\n\nid: 2\ndata: {"type":"done"}\n\n'));
  stream.close(); await wait(()=>$('ai-dock').dataset.busy==='0');
  $('ai-launcher').click();
  assert($('ai-dock').textContent?.includes('新回复'),'hidden task result was lost');
  input.value='继续';document.querySelector<HTMLButtonElement>('.ai-send')!.click();
  await wait(()=>requests.length===2);
  assert(requests[1].conversationId==='new-conversation','old clear detached the new task context');
  stream.enqueue(new TextEncoder().encode('id: 1\ndata: {"type":"done"}\n\n'));stream.close();
  await wait(()=>$('ai-dock').dataset.busy==='0');
  $('ai-panel-close').click(); $('ai-launcher').click();
  assert(!document.querySelector('.ai-msg-user'),'ordinary idle reopen did not start fresh');
  localStorage.removeItem('nas-webterm.aiConversation');
}
