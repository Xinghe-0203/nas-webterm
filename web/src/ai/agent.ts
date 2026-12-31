/**
 * AI Agent 的前端驱动。
 *
 * 只负责「发请求、解析 SSE、把事件交给面板」；界面全部在 ai-panel.ts。
 * 与 1.0.x 的终端内渲染相比，最大的变化是 **AI 的文字不再写进 xterm**：
 * 终端只留给 shell 命令与命令输出，AI 的说明、命令卡片、执行结果都在右侧面板里，
 * 两者在视觉上彻底分开，不会再叠在一起。
 */

import { AiPanel, type PendingCommand, type StepView } from './panel';
import { withStreamDeadline } from './stream-deadline';
import { withRequestTimeout } from '../requestTimeout';
import { ToolFilter, stripProtocolTags } from './tool-filter';
import { getConversation, type Conversation } from './history';

export interface AgentHooks {
  /** 网关前缀，末尾带斜杠 */
  base: string;
  /** 当前会话 id */
  getSid: () => string;
  /** 右侧面板 */
  panel: AiPanel;
  /** 状态变化（顶栏按钮呼吸 / 面板头部状态） */
  onState?: (state: 'idle' | 'running') => void;
}

const MAX_HISTORY = 12;
/** 当前会话 id 记在这里：刷新页面后自动恢复上一次聊到一半的对话。 */
const CONV_KEY = 'nas-webterm.aiConversation';

interface ChatTurn {
  role: 'user' | 'assistant';
  content: string;
}

function readStoredConversation(): string {
  try {
    return localStorage.getItem(CONV_KEY) ?? '';
  } catch {
    return '';
  }
}

function storeConversation(id: string): void {
  try {
    if (id) localStorage.setItem(CONV_KEY, id);
    else localStorage.removeItem(CONV_KEY);
  } catch {
    /* 隐私模式下不可用 */
  }
}

export class AgentRunner {
  private hooks: AgentHooks;
  private turns: ChatTurn[] = [];
  /** 服务端聊天记录的会话 id（空 = 还没开始聊 / 新对话） */
  private convId = readStoredConversation();
  private busy = false;
  private abort: AbortController | null = null;
  private runId = '';
  private activeSid = '';
  /** 本次消息的请求 id：同一条消息的所有重试共用一个值 */
  private requestId = '';
  /** 已经收到的最后一条事件序号：断线重连时带上，服务端补发漏掉的 */
  private lastSeq = 0;
  /** 已经渲染过的事件序号：重连补发时跳过，避免同一段话出现两遍 */
  private renderedSeq = 0;
  private serverError = false;
  /** 本轮实际显示在面板上的文字（已过滤协议标签）→ 本地历史用它 */
  private shown = '';
  private historyRevision = 0;
  private filter = new ToolFilter();
  /** 本轮是否已经收到 done / error：收到就说明服务端正常收尾了 */
  private sawDone = false;
  /** 按 step 记录卡片，用于把 observed 事件对回正确的卡片 */
  private steps = new Map<number, StepView>();

  constructor(hooks: AgentHooks) {
    this.hooks = hooks;
  }

  get isBusy(): boolean {
    return this.busy;
  }

  /** Changes on starting a turn, clearing the panel or switching conversation. */
  get conversationRevision(): number { return this.historyRevision; }

  /** 当前正在聊的会话 id（聊天记录列表用它高亮）。 */
  get conversationId(): string {
    return this.convId;
  }

  /** 清空对话历史（面板清空由调用方负责），并开始一段新对话。 */
  reset(): void {
    this.historyRevision += 1;
    this.turns = [];
    this.steps.clear();
    this.convId = '';
    storeConversation('');
  }

  /** 忘掉当前会话但不清面板（删除记录时用）。 */
  forgetConversation(): void {
    this.stop();
    this.historyRevision += 1;
    this.turns = [];
    this.steps.clear();
    this.convId = '';
    storeConversation('');
  }

  /** 从历史里打开一段对话：回显到面板，并接着它继续聊。 */
  openConversation(conv: Conversation): void {
    this.historyRevision += 1;
    this.turns = [];
    for (const turn of conv.turns) {
      if (turn.user) this.turns.push({ role: 'user', content: turn.user });
      const assistant = stripProtocolTags(turn.assistant ?? '');
      if (assistant.trim()) this.turns.push({ role: 'assistant', content: assistant });
    }
    this.steps.clear();
    this.convId = conv.id;
    storeConversation(conv.id);
    this.hooks.panel.renderConversation(conv);
  }

  /**
   * 页面加载时恢复上一次的会话。
   *
   * 只负责把面板画出来；之后发消息时服务端会用存好的历史做上下文，
   * 所以模型也「记得」之前聊过什么。
   */
  async restoreLast(): Promise<void> {
    // A slow initial config read may finish after another UI action has
    // already started a task. Never replace that task's live panel with history.
    if (this.busy) return;
    const id = this.convId;
    if (!id) return;
    const revision = this.historyRevision;
    const conv = await getConversation(this.hooks.base, id);
    if (revision !== this.historyRevision) return;
    if (conv === undefined) {
      // 网络抖动 / 服务暂时不可用：保留 id，下次打开页面再试，
      // 不要因为一次请求失败就把用户正在聊的会话忘掉。
      return;
    }
    if (conv === null) {
      // 记录被删了 / 服务端换了数据：静默当作新对话
      this.convId = '';
      storeConversation('');
      return;
    }
    this.openConversation(conv);
  }

  /** 打断正在进行的任务。 */
  stop(): void {
    if (this.abort) {
      this.abort.abort();
      this.abort = null;
    }
    if (this.runId || (this.busy && this.activeSid && this.requestId)) {
      const target = this.runId
        ? { runId: this.runId }
        : { sid: this.activeSid, requestId: this.requestId };
      // 即使初次请求尚未收到 runId，也只取消这条已发出的请求，而非整个标签页。
      const requestId = this.requestId;
      const revision = this.historyRevision;
      void this.sendDecision({ ...target, decision: 'stop' }).then((ok) => {
        if (!ok && !this.busy && this.requestId === requestId && this.historyRevision === revision) {
          this.hooks.panel.addNotice('未收到服务端的停止确认，请查看任务状态。', 'error');
        }
      });
    }
    this.activeSid = '';
    this.runId = '';
    if (this.busy) {
      this.busy = false;
      for (const view of this.steps.values()) view.markDone();
      this.steps.clear();
      this.hooks.panel.finish();
      this.hooks.panel.addNotice('已请求停止。');
      this.hooks.onState?.('idle');
    }
  }

  /** 执行一次自然语言任务。返回时任务已经结束（成功、失败或被中断）。 */
  async run(text: string): Promise<void> {
    if (this.busy) {
      this.hooks.panel.addNotice('上一条任务还在进行，先停止它再发新的请求。', 'error');
      return;
    }
    const sid = this.hooks.getSid();
    if (!sid) {
      this.hooks.panel.addNotice('当前标签页没有活动会话，无法执行。', 'error');
      return;
    }

    this.busy = true;
    this.activeSid = sid;
    this.historyRevision += 1;
    this.serverError = false;
    this.shown = '';
    this.filter = new ToolFilter();
    this.sawDone = false;
    this.steps.clear();
    this.runId = '';
    // 每次用户发新消息生成一个请求 id：网络重试沿用它，用户主动再发
    // 一条同样的消息则会换新的 id（服务端据此区分「重试」和「又发了一条」）。
    this.requestId =
      globalThis.crypto?.randomUUID?.() ??
      `req-${Date.now()}-${Math.random().toString(16).slice(2)}`;
    // 新任务的事件序号从 1 重新开始，旧序号不能带过去
    this.lastSeq = 0;
    this.renderedSeq = 0;
    this.hooks.onState?.('running');
    const controller = new AbortController();
    this.abort = controller;
    // 本次请求由服务端单独拼进 messages；历史里只带之前的轮次，
    // 否则同一句话会出现两次（一次裸文本、一次带终端上下文），模型容易重复执行。
    const history = this.turns.slice(-MAX_HISTORY);
    this.turns.push({ role: 'user', content: text });

    const { panel } = this.hooks;
    panel.addUser(text);
    // 不要预先造一个空的助手气泡：思考阶段会先插入「思考过程」卡片，
    // 空气泡会留下一个只有头像的空白消息。正文到达时 appendMarkdown 会懒创建。
    panel.setStatus('thinking');
    let finishStatus: 'idle' | 'error' = 'idle';

    try {
      await this.streamWithRetry(sid, text, history, this.abort.signal);
    } catch (e) {
      const err = e as Error;
      if (this.abort === controller && err.name !== 'AbortError') {
        // 这次请求没有拿到任何回复：本地历史里那条用户消息也撤回，
        // 否则下一轮的上下文里会留下一条「没有人回答」的问题。
        const last = this.turns[this.turns.length - 1];
        if (last?.role === 'user' && last.content === text) this.turns.pop();
        finishStatus = 'error';
        panel.addNotice(`AI 请求失败：${err.message}`, 'error');
      }
    } finally {
      if (this.abort !== controller) return;
      this.busy = false;
      this.abort = null;
      this.activeSid = '';
      this.runId = '';
      this.shown = '';
      for (const view of this.steps.values()) view.markDone();
      this.steps.clear();
      panel.finish(this.serverError ? 'error' : finishStatus);
      this.hooks.onState?.('idle');
    }
  }

  private async stream_(
    sid: string,
    text: string,
    history: ChatTurn[],
    signal: AbortSignal,
    resume: boolean,
    touch: () => void,
  ): Promise<void> {
    const path = resume ? "api/ai/agent/resume" : "api/ai/agent";
    const res = await fetch(`${this.hooks.base}${path}`, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(resume ? { sid, runId: this.runId, requestId: this.requestId, afterSeq: this.lastSeq } : {
        sid,
        text,
        messages: history,
        // 服务端据此把这一轮追加到同一条聊天记录里；空 = 新会话
        conversationId: this.convId,
        requestId: this.requestId,
        afterSeq: this.lastSeq,
      }),
      signal,
    });

    signal.throwIfAborted();
    touch();
    if (!res.ok || !res.body) {
      const detail = await res.text().catch(() => '');
      const err = new Error(`HTTP ${res.status}${detail ? ` ${detail.slice(0, 200)}` : ''}`);
      // 4xx 是请求本身的问题（比如会话已有任务在跑 → 409），重试没用，
      // 只会让用户白等十几秒才看到错误。
      err.name = res.status >= 400 && res.status < 500 ? 'HttpClientError' : 'HttpServerError';
      throw err;
    }
    if (res.headers.get('content-type')?.toLowerCase().includes('text/html')) {
      await res.body.cancel().catch(() => {});
      const err = new Error('网关返回了网页而非 AI 事件流，请检查登录状态和网关转发。');
      err.name = 'HttpClientError';
      throw err;
    }
    const returnedRun = res.headers.get('x-run-id');
    if (returnedRun && this.runId && returnedRun !== this.runId) {
      await res.body.cancel().catch(() => {});
      throw new Error('重连返回了不同的任务，已拒绝处理。');
    }
    this.runId = returnedRun || this.runId;
    // 新会话由服务端分配 id，记下来供下一轮和「聊天记录」使用
    const conv = res.headers.get('x-conversation-id') ?? '';
    if (conv) {
      this.convId = conv;
      storeConversation(conv);
    }

    await this.consume(res.body, signal, touch);
  }

  /** 读取 SSE 流并逐条处理事件。 */
  private async consume(body: ReadableStream<Uint8Array>, signal: AbortSignal, touch: () => void): Promise<void> {
    const reader = body.getReader();
    const decoder = new TextDecoder();
    let buf = '';
    const separator = /\r?\n\r?\n/g;

    try {
      for (;;) {
        const { value, done } = await reader.read();
        signal.throwIfAborted();
        if (done) throw new Error('事件流提前结束');
        if (value.byteLength) touch();
        buf += decoder.decode(value, { stream: true });
        for (;;) {
          // SSE allows CRLF and multiline data; id may appear after data. Wait
          // for a complete event before applying it or advancing the replay cursor.
          const sep = separator.exec(buf);
          if (!sep) {
            // CRLF delimiters can straddle two reads; scan only the new tail.
            separator.lastIndex = Math.max(0, buf.length - 3);
            break;
          }
          separator.lastIndex = 0;
          const lines = buf.slice(0, sep.index).split(/\r?\n/);
          buf = buf.slice(sep.index + sep[0].length);
          let seq = 0;
          const data: string[] = [];
          for (const line of lines) {
            if (line.startsWith('id:')) {
              const n = Number(line.slice(3).trim());
              if (Number.isSafeInteger(n) && n > 0) seq = n;
            } else if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''));
          }
          if (!data.length || (seq > 0 && seq <= this.renderedSeq)) continue;
          const payload = data.join('\n');
          if (!payload || payload === '[DONE]') continue;
          if (seq !== this.renderedSeq + 1) throw new Error('AI 事件序号不连续，正在查找缺失的事件');
          const ev: unknown = JSON.parse(payload);
          if (!ev || typeof ev !== 'object' || !('type' in ev)) throw new Error('AI 事件格式无效');
          await this.handleEvent(ev as Record<string, unknown>);
          signal.throwIfAborted();
          if (seq > 0) this.lastSeq = this.renderedSeq = seq;
          if (this.sawDone) return;
        }
      }
    } finally {
      // 解析错误或中止也要释放旧 SSE；不要让它占住服务端的订阅。
      await reader.cancel().catch(() => {});
      reader.releaseLock();
    }
  }


  /**
   * 发请求，断了就重试。
   *
   * 断线的原因多半不是「任务出错了」，而是网络抖了一下（手机切后台、
   * 锁屏、地铁里断网）。这里退避重试几次；服务端那边同一会话如果还有
   * 任务在跑，会把请求接回去（不新开一个），并把断线期间漏掉的事件
   * 按序号补上。
   */
  private async streamWithRetry(
    sid: string,
    text: string,
    history: ChatTurn[],
    signal: AbortSignal,
  ): Promise<void> {
    const maxAttempts = 6;
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      try {
        signal.throwIfAborted();
        // 请求是否送达未知时只用 sid/requestId 查找原任务。即使中途服务重启，
        // 也不能把用户的一次发送变为第二次执行。找不到则明确报错。
        await withStreamDeadline(signal, (connection, touch) =>
          this.stream_(sid, text, history, connection, attempt > 0, touch));
        return;
      } catch (e) {
        const err = e as Error;
        if (signal.aborted || err.name === 'AbortError') throw e;
        // 4xx（如 409 已有任务在跑）重试没有意义，直接报给用户
        if (err.name === 'HttpClientError') throw e;
        if (attempt === maxAttempts - 1) throw e;
        // 退避后重试：网络抖动通常几秒就恢复
        await new Promise((r) => window.setTimeout(r, 600 * (attempt + 1)));
      }
    }
  }


  private async handleEvent(ev: Record<string, unknown>): Promise<void> {
    const type = String(ev.type ?? '');
    const { panel } = this.hooks;

    if (type === 'start' || type === 'command' || type === 'skipped') {
      if (typeof ev.runId === 'string' && ev.runId) {
        if (this.runId && this.runId !== ev.runId) throw new Error('AI 事件不属于当前任务');
        this.runId = ev.runId;
      }
      if (type === 'start') return;
    }
    if (type === 'skipped') {
      if (Number.isSafeInteger(ev.step)) this.steps.get(Number(ev.step))?.markSkipped();
      return;
    }

    if (type === 'md') {
      const delta = String(ev.text ?? '');
      if (!delta) return;
      // 思考结束、正文开始流式输出：顶部状态从「思考中」切到「回复中」，
      // 用户一眼能分清模型是在想还是在作答。
      panel.setStatus('thinking', '回复中');
      // 工具标签（<execute_command>…</execute_command>）是协议，不显示给用户
      const safe = this.filter.push(delta);
      if (safe) {
        this.shown += safe;
        panel.startAssistant();
        panel.appendMarkdown(safe);
      }
      return;
    }

    if (type === 'thinking_start') {
      panel.startThinking(Number(ev.step ?? 0));
      return;
    }

    if (type === 'thinking') {
      panel.appendThinking(Number(ev.step ?? 0), String(ev.text ?? ''));
      return;
    }

    if (type === 'thinking_end') {
      panel.endThinking(Number(ev.step ?? 0), Number(ev.seconds ?? 0));
      return;
    }

    if (type === 'command') {
      const cmd: PendingCommand = {
        command: String(ev.command ?? ''),
        purpose: String(ev.purpose ?? ''),
        danger: Boolean(ev.danger),
        reason: String(ev.reason ?? ''),
        needsApproval: Boolean(ev.needsApproval ?? !ev.auto),
      };
      // 新服务端会逐步审批。保留 auto 标记用于显示旧服务端的已排队步骤。
      const auto = Boolean(ev.auto);
      const step = Number(ev.step ?? 0);
      if (!this.runId || !Number.isSafeInteger(ev.step) || step < 0) throw new Error('命令缺少任务或步骤标识');

      // 断线重连补发时，同一条命令可能出现两次（旧卡片还挂在面板上）：
      // 这一步已经有卡片就直接复用，别叠出第二张——否则用户会看到两个
      // 「待确认」，点哪个都只对一半。旧卡片上的按钮仍然有效（它的
      // answer 回调还在等用户点击）。
      if (this.steps.has(step)) return;

      // 命令卡片之前的说明文字先收尾
      const tail = this.filter.finish();
      if (tail) {
        this.shown += tail;
        panel.startAssistant();
        panel.appendMarkdown(tail);
      }
      this.filter = new ToolFilter();
      panel.endAssistant();

      // The panel is shared across terminal tabs. A run remains bound to its
      // original PTY even if another tab is now visible.
      const targetSid = this.activeSid;
      const { view, answer } = panel.addCommand(cmd, step, auto, () =>
        !!targetSid && this.hooks.getSid() === targetSid);
      this.steps.set(step, view);

      if (auto) return;
      const owner = this.abort;
      const runId = this.runId;
      void answer.then(async (decided) => {
        if (!decided || !owner || this.abort !== owner || this.sawDone || this.runId !== runId) return;
        const ok = await this.decide(runId, decided.decision, decided.command, step);
        if (this.abort !== owner || this.sawDone) return;
        if (!ok) {
          view.markError('审批未确认，请查看当前任务状态。');
        } else if (decided.decision === 'skip') view.markSkipped();
        else if (decided.decision === 'stop') view.markStopped();
        // A successful approval response is not evidence that PTY write succeeded.
      });
      return;
    }

    if (type === 'exec') {
      // PTY 自己会回显命令，终端里不重复打印；面板卡片标题已经显示命令。
      const step = Number(ev.step ?? 0);
      this.steps.get(step)?.markRunning(typeof ev.command === 'string' ? ev.command : undefined);
      return;
    }

    if (type === 'observed') {
      const step = Number(ev.step ?? 0);
      const output = String(ev.output ?? '');
      const timedOut = Boolean(ev.timedOut);
      const exitCode = typeof ev.exitCode === 'number' ? ev.exitCode : null;
      this.steps.get(step)?.setOutput(output, timedOut, exitCode);
      if (timedOut) panel.addNotice('命令执行超时，只读到了部分输出。');
      else if (exitCode !== null && exitCode !== 0) {
        panel.addNotice(`上一条命令退出码 ${exitCode}，模型会据此调整下一步。`);
      }
      panel.setStatus('thinking');
      return;
    }

    if (type === 'error') {
      this.serverError = true;
      panel.endAssistant();
      panel.endAllThinking();
      panel.addNotice(String(ev.error ?? '未知错误'), 'error');
      return;
    }

    if (type === 'done') {
      // 重连时补发的 done 可能不止一条（服务端不同退出路径都发过），
      // 只处理第一条：否则助手回复会被重复推进历史、卡片被重复标记。
      if (this.sawDone) return;
      this.sawDone = true;
      panel.endAllThinking();
      // 本地历史只存**用户看到的内容**。服务端发来的 done.text 是原始输出
      // （含 <execute_command> 协议标签），存进去会让下一轮的对话上下文
      // 和界面不一致；服务端本来也会用自己保存的历史，这里只是兜底。
      const tail = this.filter.finish();
      if (tail) {
        this.shown += tail;
        panel.startAssistant();
        panel.appendMarkdown(tail);
      }
      if (this.filter.sawToolMarkup && !this.serverError) {
        this.serverError = true;
        panel.addNotice('模型返回了工具调用文本，但没有对应的服务端命令事件。请检查模型接口是否支持工具调用；面板不会执行正文里的命令。', 'error');
      }
      const raw = this.shown;
      panel.endAssistant();
      // 出错 / 被停止时可能一个字都没显示：不要往本地历史塞空回复
      if (raw.trim()) this.turns.push({ role: 'assistant', content: raw });
      return;
    }
  }

  private decide(runId: string, decision: string, command?: string, step?: number): Promise<boolean> {
    if (!runId) return Promise.resolve(false);
    return this.sendDecision({ runId, decision, command, step });
  }

  private async sendDecision(payload: { decision: string; runId?: string; sid?: string; requestId?: string; command?: string; step?: number }): Promise<boolean> {
    try {
      return await withRequestTimeout(async signal => {
        const response = await fetch(`${this.hooks.base}api/ai/agent/decide`, {
          method: 'POST', signal, credentials: 'same-origin',
          headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
        });
        if (!response.ok) return false;
        // A login redirect can end at a 200 HTML page; that's not a server ACK.
        return response.status === 204 || (await response.json()).ok === true;
      }, 15_000);
    } catch {
      return false;
    }
  }
}
