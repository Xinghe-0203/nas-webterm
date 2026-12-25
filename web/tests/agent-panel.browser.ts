// Browser fixture: bundle with esbuild (--loader:.css=empty) and load in an empty page.
import { AiPanel } from '../src/ai/panel';
import { AgentRunner } from '../src/ai/agent';
import { verifyProviderForm } from './provider-form.browser';

(async () => {
  const root = document.body.appendChild(document.createElement('section'));
  const panel = new AiPanel(root);
  const runner = new AgentRunner({ panel, base: '/', getSid: () => 'fixture-sid' });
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
      assert(payload.runId === 'r' && payload.step === 1 && payload.decision === 'run', 'approval ownership');
      return new Promise<Response>(resolve => { ack = resolve; });
    }
    seq = 0;
    return new Response(new ReadableStream({start(c){stream=c;}}), {headers:{'x-run-id':'r','Content-Type':'text/event-stream'}});
  };
  const current = runner.run('fixture');
  emit('command', {runId:'r',command:'printf original',auto:false,needsApproval:true});
  await wait(() => cardState() === 'pending');
  (selector('.ai-step-actions button') as HTMLButtonElement).click();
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
  await verifyProviderForm();
  console.log('PASS: card lifecycle, acknowledgment race and DSML fallback');
})().then(() => { document.body.dataset.result = 'PASS'; }).catch(err => {
  document.body.dataset.result = 'FAIL: ' + String(err);
});
