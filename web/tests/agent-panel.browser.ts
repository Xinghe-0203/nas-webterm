// Browser fixture: bundle with esbuild (--loader:.css=empty) and load in an empty page.
import { AiPanel } from '../src/ai/panel';
import { AgentRunner } from '../src/ai/agent';
import { verifyAgentPolicy } from './ai-policy.browser';
import { verifyProviderForm } from './provider-form.browser';
import { verifyHistoryDialog } from './history-dialog.browser';

(async () => {
  const root = document.body.appendChild(document.createElement('section'));
  const panel = new AiPanel(root);
  let activeSid = 'fixture-sid';
  const runner = new AgentRunner({ panel, base: '/', getSid: () => activeSid });
  const assert = (ok: unknown, msg: string) => { if (!ok) throw new Error(msg); };
  const tick = () => new Promise<void>(r => setTimeout(r, 0));
  const wait = async (ok: () => boolean) => {
    for (let i = 0; i < 100; i++) { if (ok()) return; await tick(); }
    throw new Error('missing expected DOM transition');
  };
  let stream!: ReadableStreamDefaultController<Uint8Array>, seq = 0, approvals = 0;
  let ack!: (r: Response) => void;
  const emit = (type: string, data = {}) => stream.enqueue(new TextEncoder().encode(
    'id: '+(++seq)+'\r\ndata: '+JSON.stringify({type,step:1,...data})+'\r\n\r\n'
  ));
  const selector = (s:string) => root.querySelector(s);
  const cardState = () => selector('.ai-step')?.getAttribute('data-state');
  globalThis.fetch = async (url, opts) => {
    if (String(url).endsWith('/decide')) {
      approvals++;
      const payload = JSON.parse(String(opts?.body));
      assert(payload.runId === 'r' && payload.step === 1 && payload.decision === 'run' && payload.command === 'printf edited', 'approval ownership');
      return new Promise<Response>(resolve => { ack = resolve; });
    }
    seq = 0;
    return new Response(new ReadableStream({start(c){stream=c;}}), {headers:{'x-run-id':'r','Content-Type':'text/event-stream'}});
  };
  let current!: Promise<void>;
  panel.bindComposer(text => { current = runner.run(text); }, () => runner.stop());
  panel.setReady(true);
  const input = selector('.ai-input') as HTMLTextAreaElement;
  const send = selector('.ai-send') as HTMLButtonElement;
  input.value = 'fixture draft'; activeSid = '';
  send.click(); await current;
  assert(input.value === 'fixture draft' && !runner.isBusy, 'missing PTY erased unsent draft');
  activeSid = 'fixture-sid';
  send.click();
  assert(input.value === '', 'accepted live draft not cleared');
  emit('command', {runId:'r',command:'printf original',auto:false,needsApproval:true});
  await wait(() => cardState() === 'pending');
  const card = selector('.ai-step')!;
  const action = (label: string) => [...card.querySelectorAll<HTMLButtonElement>('button')]
    .find(button => button.textContent === label)!;
  // This is one shared panel above two different terminal tabs. Neither
  // a normal click nor an edit started on A may approve while B is active.
  activeSid = 'other-terminal';
  action('确认执行').click();
  await tick();
  assert(approvals === 0 && cardState() === 'pending', 'wrong terminal tab approved a command');
  assert(root.textContent?.includes('切回'), 'wrong terminal warning missing');
  activeSid = 'fixture-sid'; action('编辑').click();
  (selector('.ai-step-editor') as HTMLTextAreaElement).value = 'printf edited';
  activeSid = 'other-terminal'; action('确认修改并执行').click();
  await tick();
  assert(approvals === 0 && cardState() === 'pending', 'edited approval lost its terminal binding');
  activeSid = 'fixture-sid'; action('确认修改并执行').click();
  await wait(() => approvals === 1);
  assert(cardState() === 'submitting', 'button click cannot claim terminal execution');
  emit('exec',{command:'printf canonical'}); await wait(() => cardState() === 'running');
  assert(selector('.ai-step-code')?.textContent === 'printf canonical', 'actual command not rendered');
  ack(new Response(null,{status:502})); await tick(); assert(cardState() === 'running', 'late ACK overrode exec');
  emit('observed',{output:'example',timedOut:false,exitCode:0});
  await wait(() => cardState() === 'done');
  assert(selector('.ai-step-output')?.textContent === 'example', 'result not rendered');
  emit('done'); await current;
  const bad = runner.run('inert compatibility fallback');
  const before = root.querySelectorAll('.ai-step').length;
  const dsml = '< | DSML | calls>< | DSML | invoke name="execute_command">not-shell</ | DSML | invoke></ | DSML | calls>';
  for (const text of dsml) emit('md',{text});
  emit('done'); await bad;
  assert(root.querySelectorAll('.ai-step').length === before && approvals === 1, 'raw text created a command');
  assert(!root.textContent?.includes('DSML') && root.textContent?.includes('没有对应的服务端命令事件'), 'protocol leak/silent discard');
  assert(selector('.ai-state-text')?.textContent === '出错', 'incorrect final status');
  // Same-status deltas must not invalidate header/composer DOM per token.
  const perf = runner.run('small tokens');
  const label = selector('.ai-state-text')!;
  emit('md',{text:'first'});
  await wait(() => label.textContent==='回复中');
  let redundantWrites = 0;
  const observer = new MutationObserver(records => { redundantWrites += records.length; });
  observer.observe(label,{childList:true,subtree:true,characterData:true});
  observer.observe(root,{attributes:true,attributeFilter:['data-busy']});
  for (let i=0;i<256;i++) emit('md',{text:'z'});
  await tick();
  observer.disconnect();
  assert(redundantWrites === 0,'identical tokens repeatedly rewrote header/composer state: '+redundantWrites);
  emit('done'); await perf;
  // Restoring archived messages must not remount an in-progress live turn.
  runner.openConversation({id:'archive',title:'archive',updatedAt:0,createdAt:0,
    turns:Array.from({length:23},(_,i)=>({user:'question '+i,assistant:'answer '+i,blocks:[],at:i}))});
  assert(root.querySelectorAll('.ai-msg-user').length===8, 'mounted entire archive on open');
  const newest=root.querySelector('.ai-msg-user');
  const live=runner.run('live during archive pagination');
  emit('md',{text:'live answer'});
  await wait(()=>label.textContent==='回复中');
  const earlier=root.querySelector<HTMLButtonElement>('.ai-history-older')!;
  earlier.click();
  assert(newest?.isConnected && root.querySelectorAll('.ai-msg-user').length===17 &&
    label.textContent==='回复中' && runner.isBusy,'loading earlier messages disturbed live task');
  earlier.click();
  assert(!root.querySelector('.ai-history-older') && root.querySelectorAll('.ai-msg-user').length===24 &&
    root.querySelector('.ai-msg-user')?.textContent==='question 0','older archive order incorrect');
  emit('done'); await live;
  await verifyAgentPolicy();
  await verifyProviderForm();
  await verifyHistoryDialog();
  console.log('PASS: card lifecycle, acknowledgment race and DSML fallback');
})().then(() => { document.body.dataset.result = 'PASS'; }).catch(err => {
  document.body.dataset.result = 'FAIL: ' + String(err);
});
