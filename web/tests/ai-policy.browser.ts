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
  let stage = 0, rejectNext = false, hangArm = false, lifetime = 30;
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
      return Response.json({ok:true});
    }
    seq=0; run++;
    return new Response(new ReadableStream({start(c){events=c;}}), {headers:{'x-run-id':'r'+run,'Content-Type':'text/event-stream'}});
  };
  const first = runner.run('review the local fixture');
  emit('start',{readOnly:false,maxSteps:6}); emit('thinking_start'); emit('thinking_end');
  emit('command',{command:'printf fixture',danger:false,requiresSecondConfirmation:true,needsApproval:true});
  await wait(()=>!!button('核对命令'));
  assert(root.querySelector('.ai-run-scope')?.textContent?.includes('1 / 6'), 'bounded step information missing');
  button('编辑')!.click();
  (root.querySelector('.ai-step-editor') as HTMLTextAreaElement).value='printf edited';
  button('核对修改后的命令')!.click();
  await wait(()=>!!button('再次确认执行'));
  assert(posted.length===1&&posted[0].decision==='arm' && posted[0].command==='printf edited', 'first click executed or edit lost');
  assert(!root.outerHTML.includes(token()),'grant written to DOM');
  // Hiding the bubble invalidates consent; changing terminal cannot consume it.
  panel.setVisible(false); panel.setVisible(true);
  assert(!button('再次确认执行'), 'close retained grant');
  button('核对命令')!.click(); await wait(()=>!!button('再次确认执行'));
  sid='fixture-B'; button('再次确认执行')!.click(); sid='fixture-A';
  assert(posted.length===2 && !button('再次确认执行'), 'wrong terminal consumed grant');
  button('核对命令')!.click(); await wait(()=>!!button('再次确认执行'));
  rejectNext=true;
  button('再次确认执行')!.click(); await wait(()=>!!button('核对命令'));
  assert(posted.length===4 && posted[3].decision==='run' && posted[3].confirmToken===token()
    && posted[3].step===0 && posted[3].runId==='r1' && posted[3].command==='printf edited',
    'final click lacked exact binding');
  assert(!button('再次确认执行'), 'rejected grant auto-retried');
  button('核对命令')!.click(); await wait(()=>!!button('再次确认执行'));
  button('再次确认执行')!.click(); await wait(()=>posted.length===6);
  assert(posted[5].confirmToken!==posted[3].confirmToken,'reused expired grant');
  emit('exec',{command:'printf edited'}); emit('observed',{output:'edited',exitCode:0}); emit('done'); await first;

  // A genuine grant also expires *locally* without a server round trip.
  // Only the fixture shortens its lifetime; production honors <=30 s.
  panel.reset();
  lifetime=0.05;
  const expiry=runner.run('arm expiry');
  emit('start',{readOnly:false,maxSteps:1});
  emit('command',{command:'printf expiry',requiresSecondConfirmation:true,needsApproval:true});
  await wait(()=>!!button('核对命令'));
  button('核对命令')!.click(); await wait(()=>!!button('再次确认执行'));
  await wait(()=>!button('再次确认执行') && !!root.textContent?.includes('确认已过期'));
  assert(posted.length===7 && posted.at(-1)?.decision==='arm','expired grant attempted to execute');
  emit('done'); await expiry;
  lifetime=30;
  panel.reset();
  const second = runner.run('cancel while arm response is delayed');
  emit('start',{readOnly:false,maxSteps:3});
  emit('command',{command:'printf harmless',danger:true,reason:'synthetic fixture',needsApproval:true});
  await wait(()=>!!button('核对命令'));
  assert(!button('编辑'),'high-risk command editing exposed');
  hangArm=true; button('核对命令')!.click();
  await wait(()=>!!finishArm);
  runner.setReadOnly(true); finishArm!();
  await wait(()=>!!root.textContent?.includes('已锁定'));
  runner.setReadOnly(false); // an existing read-only turn cannot regain permission
  emit('command',{step:1,command:'printf blocked',danger:false,needsApproval:true});
  emit('done'); await second;
  assert(!button('再次确认执行') && posted.length===8 && root.querySelectorAll('.ai-step').length===1,
    'stale arm, re-enabled config or a contradictory read-only command produced an executable card');
  root.remove();
}
