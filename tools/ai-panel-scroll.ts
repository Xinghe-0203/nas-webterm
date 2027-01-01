import type { AiPanel } from '../web/src/ai/panel.ts';

/**
 * 由 verify-ai-panel.mjs 注入已打开的真实悬浮窗，仅喂给视图事件，
 * 不发送模型请求、不写 PTY。两帧后断言，覆盖原先延迟抢滚动的回调。
 */
export async function panelScrollChecks() {
  const panel = (window as unknown as { __webterm__: { ai: { panel: AiPanel } } }).__webterm__.ai.panel;
  const thread = document.querySelector<HTMLElement>('.ai-thread')!;
  const jump = document.querySelector<HTMLButtonElement>('.ai-jump')!;
  const layout = () => new Promise<void>((resolve) =>
    requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
  const checks: [string, boolean, string][] = [];
  const check = (name: string, ok: boolean) => {
    checks.push([name, ok, `top=${thread.scrollTop}, height=${thread.scrollHeight}, view=${thread.clientHeight}`]);
  };
  const near = (a: number, b: number) => Math.abs(a - b) <= 2;
  const atEnd = () => near(thread.scrollTop + thread.clientHeight, thread.scrollHeight);
  const y = (el: HTMLElement) => el.getBoundingClientRect().top - thread.getBoundingClientRect().top;
  const longText = '对话中的段落。\n\n'.repeat(45);
  const lines = '很长的一行日志。\n'.repeat(80);
  const cmd = { command: 'df -h', purpose: '磁盘容量', reason: '', danger: false, needsApproval: false };
  panel.reset();
  panel.addUser('滚动测试');
  panel.appendMarkdown(longText);
  panel.startThinking(0);
  panel.appendThinking(0, lines);
  await layout();
  check('长思考默认跟随最新内容', atEnd());
  thread.scrollTop = 48;
  await layout();
  panel.appendThinking(0, lines);
  await layout();
  check('用户上翻后新思考不抢滚动，回底按钮可见', near(thread.scrollTop, 48) && jump.offsetHeight > 0);
  panel.endThinking(0);
  const step = panel.addCommand(cmd, 0, true);
  await layout();
  check('新步骤不抢滚动', near(thread.scrollTop, 48));
  jump.click();
  await layout();
  check('点击跳到最新恢复贴底', atEnd() && jump.hidden);

  const command = thread.querySelector<HTMLButtonElement>('.ai-step-head')!;
  const before = y(command);
  command.click();
  step.view.setOutput(lines, false, 0);
  panel.appendMarkdown(longText);
  panel.endAssistant();
  await layout();
  check('手动展开的命令在收到长输出和回复后仍保留原位', command.getAttribute('aria-expanded') === 'true' && near(y(command), before));
  thread.scrollTop += y(command.parentElement!) + 160;
  await layout();
  const stickyTop = y(command);
  command.click();
  await layout();
  check('从长输出中部收起后，吸顶标题不消失', stickyTop >= 0 && near(y(command), stickyTop) && command.getAttribute('aria-expanded') === 'false');
  panel.finish();
  const think = thread.querySelector<HTMLButtonElement>('.ai-think-head')!;
  thread.scrollTop += y(think.parentElement!) - 64;
  await layout();
  think.click();
  await layout();
  thread.querySelector<HTMLButtonElement>('.ai-think-row')!.click();
  await layout();
  const detail = thread.querySelector<HTMLElement>('.ai-think-text')!;
  check('回复完成后展开思考不跳页，长思考与消息共用滚轮', near(y(think), 64) && detail.scrollHeight <= detail.clientHeight + 1);
  thread.scrollTop = thread.scrollHeight;
  await layout();
  panel.appendMarkdown(longText);
  panel.endAssistant();
  await layout();
  check('手动回底后即使尚有展开卡片也能继续跟随', atEnd() && jump.hidden);

  panel.renderConversation({
    id: 'fixture', title: '', createdAt: 0, updatedAt: 0,
    turns: [{ user: '历史', assistant: '', at: 0, blocks: [
      { type: 'text', text: longText },
      { type: 'thinking', text: lines },
      { type: 'command', command: { ...cmd, auto: true, timedOut: false, exitCode: 0, output: lines } },
      { type: 'text', text: longText },
    ] }],
  });
  await layout();
  for (const kind of ['think', 'step']) {
    const head = thread.querySelector<HTMLButtonElement>(`.ai-${kind}-head`)!;
    thread.scrollTop += y(head.parentElement!) - 58;
    await layout();
    head.click();
    if (kind === 'think') thread.querySelector<HTMLButtonElement>('.ai-think-row')!.click();
    await layout();
    const opened = near(y(head), 58) && head.getAttribute('aria-expanded') === 'true';
    thread.scrollTop += 260;
    await layout();
    const beforeCollapse = y(head);
    head.click();
    await layout();
    check(`历史记录 ${kind} 展开及中途收起滚动位置稳定`, opened && beforeCollapse >= 0 && near(y(head), beforeCollapse) && head.getAttribute('aria-expanded') === 'false');
  }
  panel.reset();
  const pending = panel.addCommand({ ...cmd, needsApproval: true }, 1, false);
  const pendingCard = thread.querySelector<HTMLElement>('.ai-step')!;
  pending.view.markDone();
  const answer = await Promise.race([pending.answer, Promise.resolve('unsettled')]);
  check('任务结束撤下过期审批，不自动发送决定', answer === null &&
    pendingCard.dataset.state === 'stopped' &&
    Array.from(pendingCard.querySelectorAll<HTMLButtonElement>('.ai-step-actions button')).every((btn) => btn.disabled || btn.closest('[hidden]')));
  const unobserved = panel.addCommand(cmd, 2, true);
  unobserved.view.markDone();
  const last = () => thread.querySelector<HTMLElement>('.ai-step:last-child');
  check('无执行结果时不显示已执行', last()?.dataset.state === 'stopped' && !last()?.textContent?.includes('已执行'));
  const complete = panel.addCommand(cmd, 3, true);
  complete.view.setOutput('local fixture output', false, 0);
  complete.view.markStopped();
  check('停止任务不覆盖已有执行结果', last()?.dataset.state === 'done' && !!last()?.textContent?.includes('local fixture output'));

  panel.reset();
  await layout();
  check('新对话不保留旧的回底提示或示例提问', jump.hidden && !thread.querySelector('.ai-empty button'));
  return checks;
}
