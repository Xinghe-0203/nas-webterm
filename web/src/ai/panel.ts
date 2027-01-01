import { ThinkingTable } from './thinking-table';
/**
 * AI 聊天框（右下角悬浮窗）。
 *
 * 默认关闭，页面右下角只保留一个圆点；点开后才出现这块玻璃面板。
 * 面板像聊天软件：助手消息带头像，思考过程做成和命令卡片一样的下拉卡片，
 * 命令本身仍是一张可折叠卡片。
 *
 * 桌面浮窗可从左上角调整大小并记忆尺寸；触屏手机用独立的半屏/全屏抽屉。
 */

import { renderMarkdown, renderMarkdownParts } from './md-html';
import { ToolFilter, stripProtocolTags } from './tool-filter';
import type { Conversation, HistoryCommand } from './history';
// AI 面板的样式独立成文件：普通版的面板模块不进 bundle，这里面的样式也不会进普通版的 CSS。
import './panel.css';

export interface PendingCommand {
  target?: string;
  command: string;
  purpose: string;
  danger: boolean;
  requiresSecondConfirmation?: boolean;
  reason: string;
  /** 当前服务端每步均须审批；旧服务端可能上报 false。 */
  needsApproval: boolean;
}

export type Decision = 'run' | 'skip' | 'stop';

export interface Answer {
  decision: Decision;
  command?: string;
  confirmToken?: string;
}

export interface StepView {
  /** 命令已写入 PTY */
  markRunning(command?: string): void;
  /** 拿到命令输出与退出码（可选，用于卡片里显示） */
  setOutput(text: string, timedOut: boolean, exitCode?: number | null): void;
  markSkipped(): void;
  markStopped(): void;
  markError(message: string): void;
  markDone(): void;
  /** Distinguish a definitive denial from an ambiguous missing acknowledgement. */
  markRejected(): void;
  blockReadOnly(): void;
}

export interface StepResult {
  view: StepView;
  answer: Promise<Answer | null>;
  /** 服务端直接执行，不需要用户确认 */
  auto: boolean;
}

type Status = 'idle' | 'thinking' | 'waiting' | 'running' | 'error';

let nextDisclosure = 0;
const SIZE_KEY = 'nas-webterm.aiBubble';
const MIN_W = 320;
const MIN_H = 340;
// Use the primary pointer, not any-pointer: a desktop with a secondary touch
// screen keeps its floating panel. Landscape phones have a wider CSS viewport.
const SHEET_MEDIA = '(pointer: coarse) and (max-width: 1100px)';

/** 进行中的步骤和历史记录使用相同的标题栏。 */
function activityHeader(expanded: boolean, command?: { text: string; step: number }) {
  const kind = command ? 'ai-step' : 'ai-think';
  const head = document.createElement('button');
  head.type = 'button';
  head.className = kind + '-head';
  head.setAttribute('aria-expanded', String(expanded));

  const badge = document.createElement('span');
  badge.className = kind + '-badge';
  badge.setAttribute('aria-hidden', 'true');
  badge.innerHTML = command
    ? '<svg viewBox="0 0 20 20"><path d="m4 5 5 5-5 5m6 0h6"/></svg>'
    : '<svg viewBox="0 0 20 20"><path d="M7.5 13.5c0-2-3-2.8-3-6a5.5 5.5 0 0 1 11 0c0 3.2-3 4-3 6zm.8 3h3.4"/></svg>';

  const label = document.createElement('span');
  label.className = kind + '-label';
  head.append(badge, label);
  const cmdEl = document.createElement('code');
  const setCommand = (text: string) => {
    if (!command) return;
    cmdEl.textContent = oneLine(text);
    head.title = '第 ' + (command.step + 1) + ' 步 · ' + cmdEl.textContent;
  };
  if (command) {
    cmdEl.className = 'ai-step-cmd';
    setCommand(command.text);
    head.append(cmdEl);
  } else {
    label.textContent = '思考过程';
  }

  const state = document.createElement('span');
  state.className = kind + '-state';
  const chevron = document.createElement('span');
  chevron.className = 'ai-step-chevron';
  chevron.setAttribute('aria-hidden', 'true');
  chevron.innerHTML = '<svg viewBox="0 0 20 20"><path d="m5.5 8 4.5 4.5L14.5 8"/></svg>';
  head.append(state, chevron);
  return { head, label, state, setCommand };
}

const STATUS_TEXT: Record<Status, string> = {
  idle: '待命',
  thinking: '思考中',
  waiting: '等待确认',
  running: '执行中',
  error: '出错',
};

export class AiPanel {
  private root: HTMLElement;
  private thread: HTMLElement;
  private sheetMode = matchMedia(SHEET_MEDIA);
  private sheetHandle: HTMLButtonElement;
  private sheetFull = false;
  private closeSheet: (() => void) | null = null;
  private cancelSheetDrag: () => void = () => {};
  private stateEl: HTMLElement;
  private dotEl: HTMLElement;
  private scopeEl: HTMLElement;
  private disarmCards = new Set<() => void>();
  private composer: HTMLFormElement;
  private input: HTMLTextAreaElement;
  private sendBtn: HTMLButtonElement;
  private stopBtn: HTMLButtonElement;
  private onSubmit: ((text: string) => void) | null = null;
  private onStop: (() => void) | null = null;
  private onOpenSettings: (() => void) | null = null;
  private assistantEl: HTMLElement | null = null;
  /** 尚未定型的 Markdown 尾段；定型的块保留原始 DOM 和选区。 */
  private assistantRaw = '';
  private stableLast: ChildNode | null = null;
  private thinkingFrame = 0;
  private renderTimer = 0;
  private renderDirty = false;
  private emptyEl: HTMLElement | null = null;
  private ready = false;
  private modelButton: HTMLButtonElement;
  private status: Status = 'idle';
  /** 卡片开合与跟随分开：手动回到底部即恢复跟随，不必逐张关掉卡片。 */
  private stick = true;
  /** 过滤程序设置 scrollTop 后延迟派发的 scroll，避免覆盖刚刚做出的阅读选择。 */
  private lastTop = 0;
  /** 「跳到最新」提示：不跟随的时候露出来 */
  private jumpEl: HTMLButtonElement;
  /** 每一步的思考卡片（step → 卡片） */
  private thinking: ThinkingTable | null = null;

  constructor(root: HTMLElement) {
    this.root = root;
    this.root.classList.add('ai-bubble');
    this.root.replaceChildren();

    // 左上角拖拽调整宽度；窄屏下同时调整高度（锚定右侧，所以拖左上角最自然）
    const grip = document.createElement('div');
    grip.className = 'ai-grip';
    grip.title = '拖动调整大小';
    grip.setAttribute('aria-hidden', 'true');
    this.root.append(grip);
    this.bindResize(grip);

    this.sheetHandle = this.makeSheetHandle();
    this.root.append(this.sheetHandle);
    this.sheetMode.addEventListener('change', () => this.syncSheetMode());
    this.syncSheetMode();

    const head = document.createElement('div');
    head.className = 'ai-head';

    const state = document.createElement('span');
    state.className = 'ai-state';
    this.dotEl = document.createElement('i');
    this.dotEl.className = 'ai-dot';
    this.stateEl = document.createElement('span');
    this.stateEl.className = 'ai-state-text';
    this.stateEl.textContent = STATUS_TEXT.idle;
    state.append(this.dotEl, this.stateEl);

    const actions = document.createElement('div');
    actions.className = 'ai-actions';
    actions.append(
      this.iconButton('ai-panel-history', '聊天记录', [
        // 时钟 + 顺时针箭头：常见的「历史」图标
        'M2.4 6A5.8 5.8 0 1 1 2.8 11',
        'M2 2.8V6h3.2',
        'M8 4.8v3.4l2 1.3',
      ]),
      this.iconButton('ai-panel-new', '新对话', [
        'M8 3.4v9.2M3.4 8h9.2',
      ]),
      this.iconButton('ai-panel-settings', '设置', [
        'M8 5.6a2.4 2.4 0 1 1 0 4.8 2.4 2.4 0 0 1 0-4.8Z',
        'M6.5 1.6h3l.5 1.6 1.3.8 1.7-.3 1.5 2.6-1.2 1.2v1l1.2 1.2-1.5 2.6-1.7-.3-1.3.8-.5 1.6h-3L6 12.8 4.7 12l-1.7.3-1.5-2.6 1.2-1.2v-1L1.5 6.3 3 3.7l1.7.3L6 3.2Z',
      ]),
      this.iconButton('ai-panel-close', '收起', ['M4.2 4.2l7.6 7.6M11.8 4.2l-7.6 7.6']),
    );

    head.append(state, actions);

    this.thread = document.createElement('div');
    this.thread.className = 'ai-thread';
    this.thread.setAttribute('role', 'log');
    this.thread.setAttribute('aria-live', 'polite');
    // 用户滚到底部才继续「跟随」；往回翻看时不要被新内容拽回去
    this.thread.addEventListener('scroll', () => this.trackScroll());

    this.composer = document.createElement('form');
    this.composer.className = 'ai-composer';
    this.input = document.createElement('textarea');
    this.input.className = 'ai-input';
    this.input.rows = 1;
    this.input.spellcheck = false;
    this.input.title = 'Enter 发送，Shift+Enter 换行';
    this.input.setAttribute('aria-label', '给 AI 发消息');
    this.sendBtn = this.sendButton();
    this.stopBtn = this.stopButton();
    this.modelButton = document.createElement('button');
    this.modelButton.type = 'button';
    this.modelButton.className = 'ai-model';
    this.modelButton.title = '打开模型设置';
    this.modelButton.addEventListener('click', () => this.onOpenSettings?.());
    this.composer.append(this.input, this.modelButton, this.stopBtn, this.sendBtn);

    this.scopeEl = document.createElement('div');
    this.scopeEl.className = 'ai-run-scope';
    this.scopeEl.setAttribute('role', 'status');
    this.scopeEl.hidden = true;
    this.root.append(head, this.scopeEl, this.thread, this.composer);

    // 「跳到最新」：用户往上翻、或展开的卡片挡住新内容时露出来
    this.jumpEl = document.createElement('button');
    this.jumpEl.type = 'button';
    this.jumpEl.className = 'ai-jump';
    this.jumpEl.hidden = true;
    this.jumpEl.textContent = '跳到最新 ↓';
    this.jumpEl.addEventListener('click', () => this.scrollToEnd());
    this.composer.append(this.jumpEl);
    // 拖动面板或输入框变高时同步可见范围；上翻阅读时仍不追底。
    new ResizeObserver(() => this.maybeScrollToEnd()).observe(this.thread);

    this.input.addEventListener('input', () => this.autoGrow());
    this.input.addEventListener('keydown', (e) => {
      // 中文/日文输入法在组词状态下按回车是「确认候选词」，不是发送。
      // 不判断的话，打「内存占用」选词那一下就会把半截话发出去。
      if (e.isComposing || (e as KeyboardEvent).keyCode === 229) return;
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        this.submit();
      }
    });
    this.composer.addEventListener('submit', (e) => {
      e.preventDefault();
      this.submit();
    });
    this.sendBtn.addEventListener('click', (e) => {
      e.preventDefault();
      this.submit();
    });
    this.stopBtn.addEventListener('click', (e) => {
      e.preventDefault();
      this.onStop?.();
    });

    this.restoreSize();
    this.renderEmpty();
  }

  /** 顶部三个按钮的回调。 */
  bindHeader(onNew: () => void, onSettings: () => void, onClose: () => void): void {
    this.onOpenSettings = onSettings;
    this.closeSheet = onClose;
    this.root.querySelector('#ai-panel-new')?.addEventListener('click', onNew);
    this.root.querySelector('#ai-panel-settings')?.addEventListener('click', onSettings);
    this.root.querySelector('#ai-panel-close')?.addEventListener('click', onClose);
  }

  /** 「聊天记录」按钮的回调。 */
  bindHistory(onOpen: () => void): void {
    this.root.querySelector('#ai-panel-history')?.addEventListener('click', onOpen);
  }

  /**
   * 把一份历史会话渲染到面板里（只读，不带审批按钮）。
   *
   * 块顺序与服务端记录一致：文字、命令卡片、文字……所以看到的
   * 就是当时的对话原样。
   */
  renderConversation(conv: Conversation): void {
    this.reset();
    // Parse and mount only the most recent page. Loading older turns prepends
    // immutable history nodes; it never resets a live turn, draft or approval.
    const pageSize = 8;
    let cursor = conv.turns.length;
    const more = this.actionButton('', 'ghost');
    more.classList.add('ai-history-older');
    const page = (older: boolean): void => {
      if (!cursor) return;
      const anchor = older ? more.nextElementSibling : null;
      const top = anchor?.getBoundingClientRect().top;
      const start = Math.max(0, cursor - pageSize);
      const fragment = document.createDocumentFragment();
      this.historyNodes(conv.turns.slice(start, cursor), fragment);
      cursor = start;
      if (cursor) more.textContent = '显示更早的 ' + Math.min(cursor, pageSize) + ' 轮（剩余 ' + cursor + ' 轮）';
      if (!older) {
        this.ensureThread();
        if (cursor) this.thread.append(more);
        this.thread.append(fragment);
        this.scrollToEnd();
      } else {
        more.after(fragment);
        if (!cursor) more.remove();
        if (anchor && top !== undefined) this.thread.scrollTop += anchor.getBoundingClientRect().top - top;
        this.trackScroll();
      }
    };
    more.addEventListener('click', () => page(true));
    page(false);
  }

  private historyNodes(turns: Conversation['turns'], fragment: DocumentFragment): void {
    const message = (kind: 'user' | 'assistant', text: string) => {
      const el = document.createElement('article');
      el.className = 'ai-msg ai-msg-' + kind;
      const body = document.createElement('div');
      if (kind === 'user') { body.className = 'ai-user-text'; body.textContent = text; }
      else { body.className = 'ai-md'; body.innerHTML = renderMarkdown(text); }
      el.append(body);
      fragment.append(el);
    };
    for (const turn of turns) {
      let stepIndex = 0;
      let group: ThinkingTable | undefined;
      if (turn.user) message('user', turn.user);
      const blocks = turn.blocks?.length
        ? turn.blocks
        : [{ type: 'text' as const, text: turn.assistant }];
      let hadToolText = false;
      let hadCommand = false;
      for (const block of blocks) {
        if (block.type === 'text') {
          const filter = new ToolFilter();
          const safe = filter.push(String(block.text ?? '')) + filter.finish();
          hadToolText ||= filter.sawToolMarkup;
          if (safe.trim()) message('assistant', safe);
        } else if (block.type === 'thinking') {
          // 历史里的思考过程与实时展示同形：默认收起，点标题展开。
          const text = stripProtocolTags(String(block.text ?? ''));
          if (text.trim()) {
            group ??= this.createThinkingTable(fragment);
            const key = Number.isSafeInteger(block.step) && block.step! >= 0 ? block.step! : group.legacyKeyForBlock();
            group.append(key, text); group.end(key, block.seconds);
          }
        } else if (block.command?.command) {
          // 命令卡片要有命令本体；旧数据 / 损坏文件里的空块直接跳过
          hadCommand = true;
          this.addHistoryCommand(block.command, stepIndex, fragment);
          stepIndex += 1;
        }
      }
      if (hadToolText && !hadCommand) {
        const note = document.createElement('p');
        note.className = 'ai-notice';
        note.textContent = '这条历史回复包含工具调用文本，但记录中没有实际执行的命令。';
        fragment.append(note);
      }
    }
  }

  private createThinkingTable(parent: ParentNode): ThinkingTable {
    return new ThinkingTable(parent, activityHeader(false), (head, body) => this.bindDisclosure(head, body));
  }

  startThinking(step: number): void {
    if (!Number.isSafeInteger(step) || step < 0) return;
    this.endAssistant();
    this.setStatus('thinking');
    // Many providers send a start event with no visible reasoning. Do not
    // briefly paint an empty table or announce a made-up round in that case.
  }

  appendThinking(step: number, delta: string): void {
    if (!delta || !Number.isSafeInteger(step) || step < 0) return;
    if (!this.thinking) {
      if (!delta.trim()) return;
      this.ensureThread();
      this.endAssistant();
      this.thinking = this.createThinkingTable(this.thread);
      this.maybeScrollToEnd();
    }
    const textVisible = this.thinking.append(step, delta);
    if (this.visible && textVisible && !this.thinkingFrame) {
      this.thinkingFrame = window.requestAnimationFrame(() => {
        this.thinkingFrame = 0;
        this.maybeScrollToEnd();
      });
    }
  }

  endThinking(step: number, seconds = 0): void { this.thinking?.end(step, seconds); }
  endAllThinking(): void { this.thinking?.finishActive(); }

  /** 历史会话里的命令卡片：只读，不出现「执行 / 编辑 / 跳过」。 */
  private addHistoryCommand(cmd: HistoryCommand, step: number, fragment: DocumentFragment): void {

    const card = document.createElement('article');
    card.className = 'ai-step';
    if (cmd.danger) card.dataset.risk = 'high';
    const unknown = typeof cmd.exitCode !== 'number';
    const failed = cmd.timedOut || (!unknown && cmd.exitCode !== 0);
    card.dataset.state = failed ? 'error' : unknown ? 'stopped' : 'done';

    const { head, label, state: stateEl } = activityHeader(false, { text: cmd.command, step });
    label.textContent = failed ? '执行失败' : unknown ? '已提交到终端' : '已执行';
    stateEl.textContent = cmd.timedOut
      ? '超时'
      : typeof cmd.exitCode === 'number' && cmd.exitCode !== 0
        ? `退出码 ${cmd.exitCode}`
        : unknown ? '退出码未知' : '';

    const body = document.createElement('div');
    body.className = 'ai-step-body';
    body.hidden = true;

    if (cmd.purpose) {
      const purpose = document.createElement('p');
      purpose.className = 'ai-step-purpose';
      purpose.textContent = cmd.purpose;
      body.append(purpose);
    }
    if (cmd.danger) {
      const warn = document.createElement('p');
      warn.className = 'ai-step-danger';
      warn.textContent = '高危操作';
      body.append(warn);
    }
    const cmdBlock = document.createElement('pre');
    cmdBlock.className = 'ai-step-code';
    cmdBlock.setAttribute('aria-label', '命令原文');
    cmdBlock.textContent = cmd.command;
    body.append(cmdBlock);

    if (cmd.output.trim()) {
      const output = document.createElement('pre');
      output.className = 'ai-step-output';
      output.setAttribute('aria-label', '终端输出');
      output.textContent = cmd.output.trim();
      body.append(output);
    }
    if (cmd.timedOut) {
      const note = document.createElement('p');
      note.className = 'ai-step-note';
      note.textContent = '命令执行超时，这里只是已读取的部分输出。';
      body.append(note);
    }

    card.append(head, body);
    fragment.append(card);
    this.bindDisclosure(head, body);
  }

  /** 输入框发送 / 停止。 */
  bindComposer(onSubmit: (text: string) => void, onStop: () => void): void {
    this.onSubmit = onSubmit;
    this.onStop = onStop;
  }

  setVisible(visible: boolean): void {
    if (!visible) {
      this.cancelSheetDrag();
      this.disarmApprovals(); // Hiding cancels an in-flight grant, never the proposal or the task.
      this.setSheetSize(false);
    }
    this.root.hidden = !visible;
    // display:none 时无法测量历史回显；重新打开时也要刷新回底提示。
    if (visible) this.maybeScrollToEnd();
  }

  get hasDraft(): boolean { return this.input.value.length > 0; }

  get visible(): boolean {
    return !this.root.hidden;
  }

  /** 模型是否已配置；空状态据此给出对应文案。 */
  setScope(text: string): void {
    if (this.scopeEl.textContent !== text) this.scopeEl.textContent = text;
    this.scopeEl.hidden = !text;
  }

  disarmApprovals(): void {
    for (const disarm of this.disarmCards) disarm();
  }

  setReady(ready: boolean): void {
    this.ready = ready;
    if (this.emptyEl) this.renderEmpty();
    this.updateComposer();
  }

  setModel(label: string): void {
    this.modelButton.textContent = label || '配置模型';
    this.modelButton.title = label ? `模型设置 · ${label}` : '打开模型设置';
  }

  setStatus(status: Status, text?: string): void {
    // Streaming Markdown reports the same state for every token. Avoid
    // replacing text nodes and rewriting composer attributes for identical updates.
    const label = text ?? STATUS_TEXT[status];
    if (this.status === status && this.dotEl.dataset.state === status && this.stateEl.textContent === label) return;
    this.status = status;
    this.stateEl.textContent = label;
    this.dotEl.dataset.state = status;
    this.updateComposer();
  }

  /** 清空当前对话（只清界面，服务端历史由 agent.ts 重置）。 */
  reset(): void {
    this.disarmApprovals();
    this.disarmCards.clear();
    this.assistantEl = null;
    this.stableLast = null;
    this.assistantRaw = '';
    if (this.thinkingFrame) {
      window.cancelAnimationFrame(this.thinkingFrame);
      this.thinkingFrame = 0;
    }
    if (this.renderTimer) {
      window.clearTimeout(this.renderTimer);
      this.renderTimer = 0;
    }
    this.renderDirty = false;
    this.thinking = null;
    this.stick = true;
    this.lastTop = 0;
    this.jumpEl.hidden = true;
    this.thread.replaceChildren();
    this.renderEmpty();
    this.setStatus('idle');
  }

  addUser(text: string): void {
    this.thinking = null;
    // A click is not a submission: with no active PTY the runner rejects it.
    // Clear only the accepted live draft, never a history render.
    if (this.input.value.trim() === text) {
      this.input.value = '';
      this.autoGrow();
    }
    this.ensureThread();
    const el = document.createElement('article');
    el.className = 'ai-msg ai-msg-user';
    const body = document.createElement('div');
    body.className = 'ai-user-text';
    body.textContent = text;
    el.append(body);
    this.thread.append(el);
    this.scrollToEnd();
  }

  /** 开启一段助手回复（后续 appendMarkdown 都追加到这段里）。 */
  startAssistant(): void {
    // 已经在写这一段：不要新建元素，否则每片增量都会变成一条独立消息，
    // 表格 / 列表这些需要跨行才能识别的结构就永远拼不起来。
    if (this.assistantEl) return;
    this.ensureThread();
    this.assistantRaw = '';
    const el = document.createElement('article');
    el.className = 'ai-msg ai-msg-assistant';
    const body = document.createElement('div');
    body.className = 'ai-md';
    el.append(body);
    this.thread.append(el);
    this.assistantEl = body;
    this.maybeScrollToEnd();
  }

  /** 流式追加一段 Markdown 原文。合并短时间内的更新，结束时立即刷新。 */
  appendMarkdown(delta: string): void {
    if (!delta) return;
    this.startAssistant();
    this.assistantRaw += delta;
    this.renderDirty = true;
    this.scheduleRender();
  }

  /** 结束当前回复（下次 appendMarkdown 会新开一段）。 */
  endAssistant(): void {
    this.flushRender();
    this.assistantEl = null;
    this.stableLast = null;
    this.assistantRaw = '';
  }

  /** 新建一张命令卡片（可折叠）。 */
  addCommand(cmd: PendingCommand, step: number, auto: boolean, isTargetVisible = () => true,
             arm?: (command?: string) => Promise<{token: string; expiresAt: number} | undefined>): StepResult {
    this.ensureThread();
    this.endAssistant();

    let settled = false;
    let resolveAnswer: (a: Answer | null) => void = () => undefined;
    const answer = new Promise<Answer | null>(resolve => { resolveAnswer = resolve; });

    const card = document.createElement('article');
    card.className = 'ai-step';
    if (cmd.danger) card.dataset.risk = 'high';
    card.dataset.state = auto ? 'queued' : 'pending';

    const { head, label, state: stateEl, setCommand } = activityHeader(!auto, { text: cmd.command, step });

    const body = document.createElement('div');
    body.className = 'ai-step-body';
    body.hidden = auto;

    if (cmd.target) {
      const target = document.createElement('p');
      target.className = 'ai-step-note';
      target.textContent = '仅在发起任务的终端执行 · ' + cmd.target.slice(0, 76);
      body.append(target);
    }
    if (cmd.purpose) {
      const purpose = document.createElement('p');
      purpose.className = 'ai-step-purpose';
      purpose.textContent = cmd.purpose;
      body.append(purpose);
    }
    const needsProof = cmd.requiresSecondConfirmation === true || cmd.danger;
    if (needsProof) {
      const warn = document.createElement('p');
      warn.className = cmd.danger ? 'ai-step-danger' : 'ai-step-caution';
      warn.textContent = cmd.danger ? '高风险命令 · ' + (cmd.reason || '请仔细核对原文') :
        '管理员或身份未确认的终端。请核对命令；点击「确认执行」仅批准本条。';
      body.append(warn);
    }

    const cmdBlock = document.createElement('pre');
    cmdBlock.className = 'ai-step-code';
    cmdBlock.setAttribute('aria-label', '命令原文');
    cmdBlock.textContent = cmd.command;
    body.append(cmdBlock);

    const output = document.createElement('pre');
    output.className = 'ai-step-output';
    output.setAttribute('aria-label', '终端输出');
    output.hidden = true;
    body.append(output);

    const actions = document.createElement('div');
    actions.className = 'ai-step-actions';
    if (!auto) body.append(actions);

    const edit = document.createElement('div');
    edit.className = 'ai-step-edit';
    edit.hidden = true;
    const textarea = document.createElement('textarea');
    textarea.className = 'ai-step-editor';
    textarea.rows = 2;
    textarea.spellcheck = false;
    textarea.value = cmd.command;
    const editActions = document.createElement('div');
    editActions.className = 'ai-step-actions';
    edit.append(textarea, editActions);
    body.append(edit);

    card.append(head, body);
    this.thread.append(card);
    const finish = this.bindDisclosure(head, body);

    const setState = (state: string, labelText: string, stateText: string): void => {
      card.dataset.state = state;
      label.textContent = labelText;
      stateEl.textContent = stateText;
    };

    const runBtn = this.actionButton('确认执行', 'primary');
    let candidate: string | undefined;
    let requestGeneration = 0;
    let armPending = false;
    const disarm = (): void => {
      requestGeneration++;
      armPending = false;
      runBtn.disabled = settled;
    };
    const dismissArm = (): void => {
      const wasPending = armPending;
      disarm();
      if (wasPending && !settled) stateEl.textContent = '已取消，未执行';
    };
    if (!auto) this.disarmCards.add(dismissArm);
    const editBtn = this.actionButton('编辑', 'ghost');
    const skipBtn = this.actionButton('跳过', 'ghost');
    const stopBtn = this.actionButton('停止', 'danger');
    editBtn.hidden = cmd.danger;
    actions.append(runBtn, editBtn, skipBtn, stopBtn);

    const settle = (result: Answer | null): void => {
      if (settled) return;
      settled = true;
      disarm();
      this.disarmCards.delete(dismissArm);
      runBtn.disabled = true;
      editBtn.disabled = true;
      skipBtn.disabled = true;
      stopBtn.disabled = true;
      resolveAnswer(result);
    };

    // 会话结束不是一次审批。只关闭按钮并解除等待，不向后端发送决定。
    const lockActions = (): void => {
      settle(null);
      actions.hidden = true;
      edit.hidden = true;
    };
    const isActive = (): boolean => ['pending', 'queued', 'submitting', 'unconfirmed', 'running'].includes(card.dataset.state ?? '');
    const submit = (result: Answer): void => {
      settle(result);
      lockActions();
      setState('submitting', '已提交', '等待服务端确认');
    };

    // Checking when the card appears is not enough: the terminal underneath
    // this floating panel may change while the approval or its editor is open.
    const canRunHere = (): boolean => {
      if (settled) return false;
      if (isTargetVisible()) return true;
      disarm();
      stateEl.textContent = '请切回发起任务的终端标签页，再确认执行';
      return false;
    };
    // One click authorizes only the exact text on this card. Privileged
    // proposals still require the server's one-shot, expiring grant. Never
    // finish an old click after an edit, panel close, stop or target switch.
    const requestRun = async (): Promise<void> => {
      if (!canRunHere() || armPending) return;
      const exact = candidate ?? cmd.command;
      let confirmToken: string | undefined;
      if (needsProof) {
        const generation = ++requestGeneration;
        armPending = true;
        runBtn.disabled = true;
        stateEl.textContent = '正在校验授权，尚未执行';
        const response = await arm?.(exact).catch(() => undefined);
        if (generation !== requestGeneration || settled) return;
        armPending = false;
        runBtn.disabled = false;
        if (!canRunHere()) return;
        if (!response || response.expiresAt <= Date.now()) {
          stateEl.textContent = '授权无效或已过期，未执行。可核对后重试。';
          return;
        }
        confirmToken = response.token;
      }
      submit({ decision: 'run', command: exact, confirmToken });
      body.hidden = false;
      head.setAttribute('aria-expanded', 'true');
      this.maybeScrollToEnd();
    };
    runBtn.addEventListener('click', () => { void requestRun(); });
    head.addEventListener('click', () => { if (body.hidden) dismissArm(); });
    skipBtn.addEventListener('click', () => {
      submit({ decision: 'skip' });
    });
    stopBtn.addEventListener('click', () => {
      submit({ decision: 'stop' });
    });

    editBtn.addEventListener('click', () => {
      if (settled || cmd.danger) return;
      disarm();
      textarea.value = candidate ?? cmd.command;
      edit.hidden = false;
      actions.hidden = true;
      textarea.focus();
      textarea.setSelectionRange(textarea.value.length, textarea.value.length);
    });

    const saveBtn = this.actionButton('确认修改并执行', 'primary');
    const cancelBtn = this.actionButton('取消', 'ghost');
    editActions.append(saveBtn, cancelBtn);
    cancelBtn.addEventListener('click', () => {
      edit.hidden = true;
      actions.hidden = false;
    });
    saveBtn.addEventListener('click', () => {
      if (!canRunHere()) return;
      const next = textarea.value;
      if (!next.trim()) {
        textarea.focus();
        return;
      }
      setCommand(next);
      cmdBlock.textContent = next;
      candidate = next;
      edit.hidden = true;
      actions.hidden = false;
      void requestRun();
    });

    if (auto) {
      label.textContent = '准备执行';
      stateEl.textContent = '';
      resolveAnswer({ decision: 'run' });
      settled = true;
    } else {
      label.textContent = '请求执行';
      stateEl.textContent = cmd.danger ? '高危 · 待确认' : '待确认';
      this.setStatus('waiting');
    }
    this.maybeScrollToEnd();

    let ackWarning: HTMLElement | undefined;
    const view: StepView = {
      blockReadOnly: () => {
        if (card.dataset.state !== 'pending') return;
        lockActions();
        setState('stopped', '已锁定', '只读分析，不可执行');
      },
      markRejected: () => {
        if (card.dataset.state !== 'submitting') return;
        lockActions();
        setState('stopped', '未执行', '授权已失效或命令已改变；不会重试。');
      },
      markRunning: (command?: string) => {
        if (!isActive()) return;
        ackWarning?.remove();
        if (command) { setCommand(command); cmdBlock.textContent = command; }
        if (card.dataset.state !== 'running') {
          lockActions();
          setState('running', '执行中', '');
          // 审批回执不能覆盖等待期间用户做出的开合选择。
          this.maybeScrollToEnd();
        }
        this.setStatus('running');
      },
      setOutput: (text: string, timedOut: boolean, exitCode?: number | null) => {
        if (!isActive()) return;
        ackWarning?.remove();
        lockActions();
        const trimmed = text.trim();
        if (!trimmed) {
          output.hidden = true;
        } else {
          output.hidden = false;
          output.textContent = trimmed;
        }
        if (timedOut) {
          setState('error', '执行失败', '超时');
          const note = document.createElement('p');
          note.className = 'ai-step-note';
          note.textContent = '命令执行超时，这里只是已读取的部分输出。';
          body.append(note);
        }
        if (typeof exitCode === 'number' && exitCode !== 0) {
          const note = document.createElement('p');
          note.className = 'ai-step-danger';
          note.textContent = `命令退出码 ${exitCode}`;
          body.append(note);
          setState('error', '执行失败', `退出码 ${exitCode}`);
        } else if (!timedOut) {
          if (exitCode == null) setState('stopped', '已收到回执', '退出码未知');
          else setState('done', '已执行', '');
        }
        finish();
      },
      markSkipped: () => {
        if (!isActive() || card.dataset.state === 'running') return;
        lockActions();
        this.markCardSkipped(card, label, stateEl, head, body);
      },
      markStopped: () => {
        if (!isActive()) return;
        lockActions();
        this.markCardStopped(card, label, stateEl, head, body);
      },
      markError: (message: string) => {
        // An ACK can be lost even though exec/observed reached the browser.
        if (card.dataset.state !== 'submitting' && card.dataset.state !== 'pending') return;
        lockActions();
        setState('unconfirmed', '审批未确认', '');
        const note = document.createElement('p');
        note.className = 'ai-step-danger';
        note.textContent = message;
        ackWarning = note;
        body.append(note);
        this.maybeScrollToEnd();
      },
      markDone: () => {
        if (isActive()) {
          lockActions();
          const pending = card.dataset.state === 'pending' || card.dataset.state === 'queued';
          setState('stopped', pending ? '未收到执行回执' : '结果未确认', '任务结束');
        }
        finish();
      },
    };

    return { view, answer, auto };
  }

  /** 一条系统提示（错误、超时、被中断等）。 */
  addNotice(text: string, kind: 'info' | 'error' = 'info'): void {
    this.ensureThread();
    this.endAssistant();
    const el = document.createElement('p');
    el.className = kind === 'error' ? 'ai-notice error' : 'ai-notice';
    el.textContent = text;
    this.thread.append(el);
    this.maybeScrollToEnd();
  }

  /** 任务结束（成功或失败）时把状态收回待命。 */
  finish(status: 'idle' | 'error' = 'idle'): void {
    this.endAssistant();
    this.endAllThinking();
    this.setStatus(status);
  }

  /** 当前输入框里的文字（供测试判断是否清空）。 */
  get draft(): string {
    return this.input.value;
  }

  /** 让输入框拿到焦点。 */
  focusInput(): void {
    this.input.focus({ preventScroll: true });
  }

  /** The opening gesture shouldn't launch a second (soft) keyboard over the chat. */
  focusWhenOpened(): void {
    if (this.useSheet) this.sheetHandle.focus({ preventScroll: true });
    else this.focusInput();
  }

  private get useSheet(): boolean {
    // fnOS can request a desktop-width document on a physical phone.
    const shortSide = Math.min(screen.width, screen.height);
    return this.sheetMode.matches || (navigator.maxTouchPoints > 0 && shortSide > 0 && shortSide <= 640);
  }

  private setSheetSize(full: boolean): void {
    this.sheetFull = full;
    this.root.dataset.sheetSize = full ? 'full' : 'half';
    this.sheetHandle.setAttribute('aria-pressed', String(full));
    this.sheetHandle.querySelector('.ai-sheet-action')!.textContent = full ? '半屏' : '全屏';
  }

  private syncSheetMode(): void {
    this.cancelSheetDrag();
    this.root.toggleAttribute('data-sheet', this.useSheet);
    this.setSheetSize(false);
  }

  private makeSheetHandle(): HTMLButtonElement {
    const button = document.createElement('button');
    button.type = 'button'; button.className = 'ai-sheet-handle';
    button.setAttribute('aria-label', '全屏显示 AI 助手');
    button.setAttribute('aria-controls', this.root.id);
    button.title = '轻点切换半屏和全屏；上拖展开，下拖收起';
    for (const [cls, text] of [['ai-sheet-title', 'AI 助手'], ['ai-sheet-grip', ''], ['ai-sheet-action', '全屏']]) {
      const span = document.createElement('span');
      span.className = cls; span.textContent = text;
      span.setAttribute('aria-hidden', 'true'); button.append(span);
    }
    // Resize only this absolute overlay, bounded by its workspace. The app
    // already sizes that workspace to the visual viewport when the IME opens.
    // Do not resize #app, the PTY, or observe our own changing dimensions.
    let pointer = -1, startY = 0, startHeight = 0, limit = 0, distance = 0, frame = 0;
    let suppressClick = false;
    const clear = () => {
      const id = pointer; pointer = -1;
      if (frame) cancelAnimationFrame(frame);
      frame = 0;
      if (id >= 0 && button.hasPointerCapture(id)) button.releasePointerCapture(id);
      this.root.style.removeProperty('--sheet-drag-height');
      this.root.removeAttribute('data-sheet-drag');
    };
    this.cancelSheetDrag = clear;
    button.addEventListener('pointerdown', e => {
      if (!this.useSheet || pointer >= 0 || !e.isPrimary || e.button !== 0) return;
      suppressClick = false;
      pointer = e.pointerId; startY = e.clientY; distance = 0;
      const box = this.root.getBoundingClientRect();
      startHeight = box.height;
      limit = Math.max(1, box.bottom - (this.root.parentElement?.getBoundingClientRect().top ?? 0) - 4);
      button.setPointerCapture(pointer);
      // A resize must not move focus away from a draft or bring up the IME.
      e.preventDefault();
    });
    button.addEventListener('pointermove', e => {
      if (e.pointerId !== pointer) return;
      distance = e.clientY - startY;
      if (!suppressClick && Math.abs(distance) < 7) return;
      suppressClick = true;
      if (!frame) frame = requestAnimationFrame(() => {
        frame = 0;
        this.root.setAttribute('data-sheet-drag', '');
        this.root.style.setProperty('--sheet-drag-height', Math.max(64, Math.min(limit, startHeight - distance)) + 'px');
      });
    });
    button.addEventListener('pointerup', e => {
      if (e.pointerId !== pointer) return;
      const delta = e.clientY - startY;
      const threshold = Math.min(64, Math.max(28, startHeight * 0.12));
      const snapped = Math.abs(delta) >= threshold;
      suppressClick ||= snapped;
      clear();
      if (!snapped) {
        if (e.pointerType === 'touch' && !suppressClick) {
          suppressClick = true;
          this.setSheetSize(!this.sheetFull); // handle taps even after Android's post-swipe click suppression
        }
        return;
      }
      if (delta < 0) this.setSheetSize(true);
      else if (this.sheetFull) this.setSheetSize(false);
      else this.closeSheet?.();
    });
    const cancel = (e: PointerEvent) => { if (e.pointerId === pointer) { suppressClick = true; clear(); } };
    button.addEventListener('pointercancel', cancel);
    button.addEventListener('lostpointercapture', cancel);
    // The touchend target remains this handle even if the geometry changed
    // at pointerup. Suppress a delayed compatibility click on the new target.
    button.addEventListener('touchend', e => {
      if (suppressClick && e.cancelable) e.preventDefault();
    }, {passive:false});
    button.addEventListener('click', e => {
      // A browser may synthesize a click after a swipe. Do not let that click
      // immediately reverse the snap. Keyboard activation has detail zero.
      if (e.detail && suppressClick) { suppressClick = false; return; }
      this.setSheetSize(!this.sheetFull);
    });
    return button;
  }

  // ------------------------------------------------------------------ 内部

  private submit(): void {
    // 正在跑任务时不允许再发：否则同一个问题会被提交两遍，
    // 两条流同时往同一个 PTY 里写命令，界面会乱成一团。
    const busy = this.status === 'thinking' || this.status === 'waiting' || this.status === 'running';
    if (busy) return;
    const text = this.input.value.trim();
    if (!text) return;
    if (!this.ready) {
      this.onOpenSettings?.();
      return;
    }
    this.onSubmit?.(text);
  }

  private updateComposer(): void {
    const busy = this.status === 'thinking' || this.status === 'waiting' || this.status === 'running';
    this.stopBtn.hidden = !busy;
    this.sendBtn.hidden = busy;
    this.input.placeholder = busy
      ? 'AI 正在处理上一条请求…'
      : this.ready
        ? '询问当前终端…  Enter 发送'
        : '配置模型后即可发送消息';
    this.root.dataset.busy = busy ? '1' : '0';
  }

  private autoGrow(): void {
    this.input.style.height = 'auto';
    this.input.style.height = `${Math.min(120, this.input.scrollHeight)}px`;
  }

  private bindResize(grip: HTMLElement): void {
    let dragging = false;
    let startX = 0;
    let startY = 0;
    let startW = 0;
    let startH = 0;

    const width = (): number => this.root.getBoundingClientRect().width;
    const height = (): number => this.root.getBoundingClientRect().height;

    const move = (e: PointerEvent): void => {
      if (!dragging) return;
      const w = Math.max(MIN_W, Math.min(window.innerWidth - 32, startW - (e.clientX - startX)));
      const h = Math.max(MIN_H, Math.min(window.innerHeight - 100, startH - (e.clientY - startY)));
      document.documentElement.style.setProperty('--bubble-w', `${Math.round(w)}px`);
      document.documentElement.style.setProperty('--bubble-h', `${Math.round(h)}px`);
    };
    const stop = (): void => {
      if (!dragging) return;
      dragging = false;
      this.root.classList.remove('resizing');
      try {
        localStorage.setItem(
          SIZE_KEY,
          JSON.stringify({ w: Math.round(width()), h: Math.round(height()) }),
        );
      } catch {
        /* 忽略 */
      }
    };

    grip.addEventListener('pointerdown', (e) => {
      dragging = true;
      startX = e.clientX;
      startY = e.clientY;
      startW = width();
      startH = height();
      this.root.classList.add('resizing');
      grip.setPointerCapture(e.pointerId);
    });
    grip.addEventListener('pointermove', move);
    grip.addEventListener('pointerup', stop);
    grip.addEventListener('pointercancel', stop);
  }

  private restoreSize(): void {
    try {
      const raw = localStorage.getItem(SIZE_KEY);
      if (!raw) return;
      const parsed = JSON.parse(raw) as { w?: number; h?: number };
      if (Number.isFinite(parsed.w)) {
        const w = Math.max(MIN_W, Math.min(720, Number(parsed.w)));
        document.documentElement.style.setProperty('--bubble-w', `${w}px`);
      }
      if (Number.isFinite(parsed.h)) {
        const h = Math.max(MIN_H, Math.min(window.innerHeight - 100, Number(parsed.h)));
        document.documentElement.style.setProperty('--bubble-h', `${h}px`);
      }
    } catch {
      /* 忽略 */
    }
  }

  private markCardSkipped(
    card: HTMLElement,
    label: HTMLElement,
    stateEl: HTMLElement,
    head: HTMLButtonElement,
    body: HTMLElement,
  ): void {
    card.dataset.state = 'skipped';
    label.textContent = '已跳过';
    stateEl.textContent = '';
    body.hidden = true;
    head.setAttribute('aria-expanded', 'false');
    this.maybeScrollToEnd();
    this.setStatus('thinking');
  }

  private markCardStopped(
    card: HTMLElement,
    label: HTMLElement,
    stateEl: HTMLElement,
    head: HTMLButtonElement,
    body: HTMLElement,
  ): void {
    card.dataset.state = 'stopped';
    label.textContent = '已停止';
    stateEl.textContent = '';
    body.hidden = true;
    head.setAttribute('aria-expanded', 'false');
    this.maybeScrollToEnd();
  }

  private actionButton(text: string, kind: 'primary' | 'ghost' | 'danger'): HTMLButtonElement {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `ai-btn ${kind}`;
    btn.textContent = text;
    return btn;
  }

  private sendButton(): HTMLButtonElement {
    const btn = document.createElement('button');
    btn.type = 'submit';
    btn.className = 'ai-send';
    btn.title = '发送（Enter）';
    btn.setAttribute('aria-label', '发送');
    btn.innerHTML =
      '<svg viewBox="0 0 16 16" width="15" height="15" aria-hidden="true"><path d="M8 12.8V3.6M4.2 7.2 8 3.4l3.8 3.8" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>';
    return btn;
  }

  private stopButton(): HTMLButtonElement {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'ai-stop';
    btn.title = '停止';
    btn.setAttribute('aria-label', '停止');
    btn.hidden = true;
    btn.innerHTML =
      '<svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><rect x="4.2" y="4.2" width="7.6" height="7.6" rx="1.6" fill="currentColor"/></svg>';
    return btn;
  }

  private iconButton(id: string, title: string, paths: string[]): HTMLButtonElement {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'ai-icon';
    btn.id = id;
    btn.title = title;
    btn.setAttribute('aria-label', title);
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('viewBox', '0 0 16 16');
    svg.setAttribute('width', '14');
    svg.setAttribute('height', '14');
    for (const d of paths) {
      const p = document.createElementNS('http://www.w3.org/2000/svg', 'path');
      p.setAttribute('d', d);
      p.setAttribute('fill', 'none');
      p.setAttribute('stroke', 'currentColor');
      p.setAttribute('stroke-width', '1.5');
      p.setAttribute('stroke-linecap', 'round');
      svg.append(p);
    }
    btn.append(svg);
    return btn;
  }

  private ensureThread(): void {
    if (this.emptyEl) {
      this.emptyEl.remove();
      this.emptyEl = null;
    }
    if (!this.thread.isConnected) this.root.append(this.thread);
  }

  /** 已就绪时只保留输入入口；尚未配置的用户仍可直接打开设置。 */
  private renderEmpty(): void {
    const wrap = document.createElement('div');
    wrap.className = 'ai-empty';
    const orb = document.createElement('div');
    orb.className = 'ai-orb';
    orb.setAttribute('aria-hidden', 'true');
    const heading = document.createElement('h2');
    heading.textContent = this.ready ? '需要我帮你做什么？' : '连接你的 AI 模型';
    wrap.append(orb, heading);
    if (!this.ready) {
      const line = document.createElement('p');
      line.textContent = '启用助手并配置接口，就能在这里分析终端输出、排查问题。';
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'ai-btn primary';
      btn.textContent = '打开设置';
      btn.addEventListener('click', () => this.onOpenSettings?.());
      wrap.append(line, btn);
    }
    this.thread.replaceChildren(wrap);
    this.emptyEl = wrap;
  }

  private scheduleRender(): void {
    if (this.renderTimer) return;
    // 超长的单个段落或代码块仍需整块解析，按未完成部分的长度降低刷新频率。
    const length = this.assistantRaw.length;
    const delay = length > 60_000 ? 200 : length > 20_000 ? 120 : 60;
    this.renderTimer = window.setTimeout(() => {
      this.renderTimer = 0;
      this.flushRender();
    }, delay);
  }

  private flushRender(): void {
    if (this.renderTimer) {
      window.clearTimeout(this.renderTimer);
      this.renderTimer = 0;
    }
    if (!this.assistantEl || !this.renderDirty) return;
    this.renderDirty = false;
    const el = this.assistantEl;
    const safe = stripProtocolTags(this.assistantRaw);
    // 保留已完成段落的 DOM，避免长回复反复重排、丢失用户选区和表格横向滚动位置。
    while (el.lastChild && el.lastChild !== this.stableLast) el.lastChild.remove();
    if (safe !== this.assistantRaw) {
      // 过滤了协议标签时不能按清理后的偏移截断原文，保留整段尾部等下一片。
      el.insertAdjacentHTML('beforeend', renderMarkdown(safe));
    } else {
      const { stable, tail, pending } = renderMarkdownParts(safe);
      if (stable) el.insertAdjacentHTML('beforeend', stable);
      this.stableLast = el.lastChild;
      if (tail) el.insertAdjacentHTML('beforeend', tail);
      this.assistantRaw = pending;
    }
    this.maybeScrollToEnd();
  }

  /** 实时卡片和历史卡片共用同一种开合行为。返回事件收尾时的处理函数。 */
  private bindDisclosure(head: HTMLButtonElement, body: HTMLElement): () => void {
    if (!body.id) body.id = 'ai-panel-detail-' + (++nextDisclosure);
    head.setAttribute('aria-controls', body.id);
    let touched = false;
    const setExpanded = (open: boolean) => {
      body.hidden = !open;
      head.setAttribute('aria-expanded', String(open));
    };
    head.addEventListener('click', () => {
      touched = true;
      // 长卡片中途收起时，吸顶标题会回到视口上方。按标题位移补偿一次即可，
      // 不去追卡片底端，也不在下一帧覆盖用户的滚轮操作。
      const top = head.getBoundingClientRect().top;
      setExpanded(body.hidden);
      const shift = head.getBoundingClientRect().top - top;
      if (Math.abs(shift) > 1) this.thread.scrollTop += shift;
      this.trackScroll();
      this.stick = body.hidden && this.atEnd();
    });
    return () => {
      // 默认展开的卡片结束时收起，但不收起手动展开或上翻过程中正在读的内容。
      if (!body.hidden && !touched) {
        const offscreen = head.getBoundingClientRect().top >= this.thread.getBoundingClientRect().bottom;
        if (this.stick || offscreen) setExpanded(false);
      }
      this.maybeScrollToEnd();
    };
  }

  private atEnd(): boolean {
    const el = this.thread;
    return el.scrollHeight - el.scrollTop - el.clientHeight <= 8;
  }

  private trackScroll(): void {
    if (!this.visible) return;
    const top = this.thread.scrollTop;
    const atEnd = this.atEnd();
    if (top !== this.lastTop) this.stick = atEnd;
    this.lastTop = top;
    this.jumpEl.hidden = atEnd;
  }

  private maybeScrollToEnd(): void {
    if (!this.visible) return;
    // 同一帧内先滚动后收到事件时，scroll 回调可能尚未执行。
    this.trackScroll();
    if (this.stick) this.scrollToEnd();
  }

  private scrollToEnd(): void {
    this.stick = true;
    this.jumpEl.hidden = true;
    if (!this.visible) return;
    this.thread.scrollTop = this.thread.scrollHeight;
    this.lastTop = this.thread.scrollTop;
  }
}

function oneLine(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}
