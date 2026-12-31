// Real history dialog, composer and runner; only the responses and their order are fixtures.
import { AiBridgeImpl } from '../src/ai/bridge-ai';
import template from '../index.html';

export async function verifyHistoryDialog(): Promise<void> {
  const markup = new DOMParser().parseFromString(template, 'text/html');
  document.body.replaceChildren(...['ai-dock', 'ai-history-dialog'].map(id => markup.getElementById(id)!));
  const $ = (id: string) => document.getElementById(id)!;
  const assert = (ok:unknown,msg:string) => { if (!ok) throw Error(msg); };
  const tick = () => new Promise<void>(r => setTimeout(r,0));
  const wait = async (f:()=>boolean) => {
    for(let i=0;i<100;i++){if(f())return; await tick();} throw Error('history fixture did not settle');
  };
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
    if(path.endsWith('/history'))return Response.json({ok:true,data:{items:[]}});
    if(path.endsWith('/decide')){stops++;return Response.json({ok:true});}
    if(path.endsWith('/agent'))return new Response(new ReadableStream({start(c){stream=c;}}),
      {headers:{'Content-Type':'text/event-stream','x-run-id':'new-run','x-conversation-id':'new-conversation'}});
    return new Response(null,{status:404});
  };
  localStorage.removeItem('nas-webterm.aiConversation');
  const bridge = new AiBridgeImpl({base:'/',getSid:()=>'fixture',sendRaw(){},onBlocked(){},onState(){}});
  await bridge.init(); bridge.setVisible(true); bridge.openHistory();
  const clear=$('ai-history-clear') as HTMLButtonElement;
  clear.click(); $('ai-history-close').click(); bridge.openHistory(); clear.click();
  assert(clears===0,'a confirmation from a dismissed dialog cleared unrelated history');
  clear.click(); await wait(()=>clears===1);
  clear.click(); clear.click(); await tick();
  assert(clears===1,'one pending clear triggered another destructive request');
  $('ai-history-close').click();
  $('ai-panel-new').click();
  const input = document.querySelector<HTMLTextAreaElement>('.ai-input')!;
  input.value='新任务';document.querySelector<HTMLButtonElement>('.ai-send')!.click();
  await wait(()=>localStorage.getItem('nas-webterm.aiConversation')==='new-conversation');
  finishClear(Response.json({ok:true}));
  await tick(); await tick();
  assert(stops===0 && $('ai-dock').dataset.busy==='1','an old clear acknowledgment stopped a new live task');
  assert(localStorage.getItem('nas-webterm.aiConversation')==='new-conversation','an old clear forgot new conversation');
  stream.enqueue(new TextEncoder().encode('id: 1\ndata: {"type":"md","text":"新回复"}\n\nid: 2\ndata: {"type":"done"}\n\n'));
  stream.close(); await wait(()=>$('ai-dock').dataset.busy==='0');
  assert($('ai-dock').textContent?.includes('新回复'),'new conversation did not finish');
}
