// Local synthetic proposals only: exercise the real controls and transport,
// never issue commands to an external terminal or use a provider credential.
import { AiPanel } from '../src/ai/panel';
import { AgentRunner } from '../src/ai/agent';

export async function verifyAgentPolicy(): Promise<void> {
  const root = document.body.appendChild(document.createElement('section'));
  const panel = new AiPanel(root);
  let sid = 'fixture-A', seq = 0, run = 0;
  const runner = new AgentRunner({panel, base:'/', getSid:() => sid});
  let events!: ReadableStreamDefaultController<Uint8Array>;
  const posted: Record<string, unknown>[] = [];
  let stage = 0, rejectNext = false, loseAck = false, hangArm = false, lifetime = 30;
  let finishArm: (() => void) | undefined;
  const token = () => 'not-a-real-grant-'+stage;
  const assert = (ok:unknown, detail:string) => { if(!ok) throw Error('policy fixture: '+detail); };
  const wait = async (check:()=>boolean) => {
    for(let i=0;i<150;i++){if(check())return; await new Promise(r=>window.setTimeout(r,2));}
    throw Error('policy fixture transition timed out: '+String(check));
  };
  const emit = (type:string, data={}) => events.enqueue(new TextEncoder().encode(
    'id: '+(++seq)+'\ndata: '+JSON.stringify({type,runId:'r'+run,step:0,...data})+'\n\n'));
  const button = (label:string) => [...root.querySelectorAll<HTMLButtonElement>('button')]
    .find(b=>!b.disabled&&!b.hidden&&b.textContent===label && !b.parentElement?.hidden);
  globalThis.fetch = async (url, opts) => {
    if (String(url).endsWith('/decide')) {
      const p = JSON.parse(String(opts?.body));
      posted.push(p);
      if (p.decision==='arm') {
        stage++;
        if (hangArm) await new Promise<void>(r=>{ finishArm=r; });
        return Response.json({ok:true,data:{confirmToken:token(),expiresInSeconds:lifetime}});
      }
      if (rejectNext && p.decision==='run') {
        rejectNext = false;
        return Response.json({ok:false,code:'confirm_required'}, {status:409});
      }
      if (loseAck && p.decision==='run') { loseAck = false; throw Error('lost response'); }
      return Response.json({ok:true});
    }
    seq=0; run++;
    return new Response(new ReadableStream({start(c){events=c;}}), {headers:{'x-run-id':'r'+run,'Content-Type':'text/event-stream'}});
  };
  const first = runner.run('review the local fixture');
  emit('start',{readOnly:false,maxSteps:6}); emit('thinking_start'); emit('thinking_end');
  emit('command',{command:'printf fixture',danger:false,requiresSecondConfirmation:true,needsApproval:true});
  await wait(()=>!!button('确认执行'));
  assert(posted.length===0, 'render authorized without a click');
  assert(root.querySelector('.ai-run-scope')?.textContent?.includes('1 / 6'), 'step information missing');
  const armThenCancel = async (cancel: () => void): Promise<void> => {
    hangArm=true; finishArm=undefined; button('确认执行')!.click();
    await wait(()=>!!finishArm); cancel();
    (finishArm as unknown as () => void)(); hangArm=false;
    await new Promise(r=>setTimeout(r,10));
  };
  await armThenCancel(()=>{panel.setVisible(false);panel.setVisible(true);});
  await armThenCancel(()=>{sid='fixture-B';});
  sid='fixture-A';
  assert(posted.length===2 && posted.every(x=>x.decision==='arm'), 'dismissed/retargeted click wrote');
  button('编辑')!.click();
  const exact = "printf ' edited ' ";
  (root.querySelector('.ai-step-editor') as HTMLTextAreaElement).value=exact;
  const go=button('确认修改并执行')!;
  go.click(); go.click(); // repeated synthetic activation must not dispatch twice
  await wait(()=>posted.length===4);
  assert(posted[2].decision==='arm' && posted[2].command===exact, 'edit lost before authorization');
  assert(posted[3].decision==='run'&&posted[3].command===exact&&posted[3].confirmToken===token()
    &&posted[3].runId==='r1'&&posted[3].step===0,'exact single-click binding lost');
  assert(!root.outerHTML.includes(token()),'grant present in DOM');
  emit('exec',{command:exact});emit('observed',{output:'edited',exitCode:0});emit('done');await first;

  const start = (command:string) => {
    panel.reset();
    const turn = runner.run('local policy fixture');
    emit('start',{readOnly:false,maxSteps:3});
    emit('command',{command,danger:true,reason:'fixture warning',needsApproval:true});
    return {turn};
  };
  const reject=start('printf reject'); rejectNext=true;
  await wait(()=>!!button('确认执行')); button('确认执行')!.click();
  await wait(()=>posted.at(-1)?.decision==='stop');
  assert(!button('确认执行') && posted.length===7 && !!root.textContent?.includes('不会重试'), 'rejected grant re-prompted or resubmitted');
  emit('done');await reject.turn;

  const lost=start('printf lost'); loseAck=true;
  await wait(()=>!!button('确认执行')); button('确认执行')!.click();
  await wait(()=>!!root.textContent?.includes('审批结果未确认'));
  assert(posted.length===9 && !button('确认执行'), 'ambiguous network result retried');
  emit('done');await lost.turn;

  const late=start('printf expired'); lifetime=0.001; hangArm=true; finishArm=undefined;
  await wait(()=>!!button('确认执行')); button('确认执行')!.click(); await wait(()=>!!finishArm);
  await new Promise(r=>setTimeout(r,12)); (finishArm as unknown as () => void)(); hangArm=false;
  await wait(()=>!!root.textContent?.includes('授权无效或已过期'));
  assert(posted.length===10 && posted.at(-1)?.decision==='arm','expired grant dispatched');
  emit('done');await late.turn;

  const second=start('printf readonly'); lifetime=30; hangArm=true; finishArm=undefined;
  await wait(()=>!!button('确认执行')); assert(!button('编辑'),'dangerous command editing exposed');
  button('确认执行')!.click(); await wait(()=>!!finishArm);
  runner.setReadOnly(true); (finishArm as unknown as () => void)();
  await wait(()=>!!root.textContent?.includes('已锁定'));
  runner.setReadOnly(false);
  emit('command',{step:1,command:'printf blocked',danger:false,needsApproval:true});
  emit('done');await second.turn;
  assert(!button('确认执行') && posted.length===11 && root.querySelectorAll('.ai-step').length===1,
    'stale grant or contradictory read-only command presented an action');
  root.remove();
}
