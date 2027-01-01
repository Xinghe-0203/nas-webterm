import { apiFetch as fetch } from '../browser-proof';
import { STORE_BUILD, openBundledDocument } from '../store-access';
/**
 * AI 版的 AI 桥接：把面板、agent、设置窗串起来。
 *
 * 只有 AI 版会 import 这个文件，普通版用 bridge-null.ts，
 * 所以这里的代码不会进普通版的 bundle。
 */

import { AiPanel } from './panel';
import { withRequestTimeout } from '../requestTimeout';
import { AgentRunner } from './agent';
import { reasoningOptions, type AiPublicConfig, type ApiProtocol } from './config';
import type { AiBridge } from './bridge';
import {
  clearConversations,
  deleteConversation,
  formatTime,
  getConversation,
  listConversations,
  type ConversationSummary,
} from './history';

const auditActionLabel: Record<string, string> = {
  proposed:'提出命令', armed:'已核对，未执行', approved:'已批准', skipped:'跳过',
  stop:'停止请求', blocked:'已拦截', dispatch_intent:'准备写入终端',
  dispatched:'已写入终端', observed:'收到执行结果', interrupted:'已中断',
};

export interface AiBridgeDeps {
  base: string;
  /** 取当前标签页的服务端会话 id */
  getSid: () => string;
  getTargetLabel?: () => string;
  /** 往当前标签页的 PTY 写输入 */
  sendRaw: (text: string) => void;
  /** 在终端里写一行系统提示 */
  onBlocked: (message: string) => void;
  /** 面板所在容器（可选，缺省由 locate() 找） */
  panelRoot?: HTMLElement;
  /** AI 设置弹窗（可选，缺省由 locate() 找） */
  settingsEl?: HTMLDialogElement | null;
  /** 状态回调：running 时更新状态点 */
  onState: (state: 'idle' | 'running') => void;
}

export class AiBridgeImpl implements AiBridge {
  readonly enabled = true;
  private historyRequest = 0;
  private openingConversation = '';
  private listRequest = 0;
  private clearArmTimer = 0;
  private clearingHistory = false;
  // One dialog opening owns its draft, independently of any in-flight save.
  private settingsSession = 0;
  private configRead = 0;
  // Acknowledgement belongs to this page and exactly this destination/data scope.
  // It is not a credential or an authorization substitute: the server enforces policy.
  private acceptedScope = '';
  private get store(): boolean {return STORE_BUILD || this.cfg?.executionProfile === 'store';}
  private scope(c: Pick<AiPublicConfig,'protocol'|'baseUrl'|'model'|'includeContext'>):string {
    return JSON.stringify([c.protocol ?? 'openai',c.baseUrl.trim().replace(/\/+$/,''),c.model.trim(),c.includeContext === true]);
  }
  private selectedRecipient():URL|null {
    const raw=(document.getElementById('ai-cfg-base') as HTMLInputElement).value.trim();
    try {
      const url=new URL(raw);
      return url.protocol==='https:' && !url.username && !url.password && !url.search && !url.hash ? url : null;
    } catch {return null;}
  }
  private showConsentScope():void {
    if (!this.store) return;
    const detail=document.getElementById('ai-consent-scope')!;
    try {
      const url = this.selectedRecipient(); if(!url) throw new Error();
      const withOutput=(document.getElementById('ai-cfg-context') as HTMLInputElement).checked;
      detail.textContent='接收端：'+url.host+' · '+(withOutput ? '包含最近终端输出' : '不附带终端输出');
    } catch {detail.textContent = '接收端未确认，请填写有效的 HTTPS 接口地址。';}
  }
  private checkConsent():boolean {
    if (!this.store) return true;
    if (this.cfg?.executionProfile !== 'store' || this.cfg.aiPolicy !== 'readOnly' || this.cfg.readOnly !== true) {
      this.settingsStatus('无法确认商店版服务策略，未发送请求。请检查安装包版本。','err'); return false;
    }
    if (!this.selectedRecipient()) {
      this.settingsStatus('请先填写不含账号、口令、查询参数或片段的 HTTPS 接口地址。未发送请求。','err');
      document.getElementById('ai-cfg-base')?.focus(); return false;
    }
    const box=document.getElementById('ai-cfg-consent') as HTMLInputElement;
    if (!box.checked) {
      this.settingsStatus('请先核对接口与数据范围，再勾选同意。未发送请求。','err'); box.focus(); return false;
    }
    return true;
  }
  private pendingSettingsWrite: Promise<void> | null = null;
  private probe: AbortController | null = null;
  private probeReported = false;

  private panel: AiPanel;
  private runner: AgentRunner | null = null;
  private cfg: AiPublicConfig | null = null;
  private deps: AiBridgeDeps & {
    panelRoot: HTMLElement;
    settingsEl: HTMLDialogElement | null;
    historyEl: HTMLDialogElement | null;
  };

  constructor(deps: AiBridgeDeps) {
    const located = AiBridgeImpl.locate();
    this.deps = {
      ...deps,
      panelRoot: deps.panelRoot ?? located.panelRoot,
      settingsEl: deps.settingsEl ?? located.settingsEl ?? null,
      historyEl: located.historyEl ?? null,
    };
    this.panel = new AiPanel(this.deps.panelRoot as HTMLElement);
  }

  /** AI 版的 DOM 都在这里找，普通版的 app.ts 不需要知道它们的 id。 */
  static locate(): {
    panelRoot: HTMLElement;
    settingsEl: HTMLDialogElement | null;
    historyEl: HTMLDialogElement | null;
  } {
    return {
      panelRoot: document.getElementById('ai-dock') as HTMLElement,
      settingsEl: document.getElementById('ai-settings-dialog') as HTMLDialogElement | null,
      historyEl: document.getElementById('ai-history-dialog') as HTMLDialogElement | null,
    };
  }

  get visible(): boolean {
    return this.panel.visible;
  }

  async init(): Promise<void> {
    const { base, getSid, panelRoot, settingsEl, onState } = this.deps;

    document.getElementById('ai-launcher')?.addEventListener('click', () => this.toggle());
    this.panel.bindHeader(
      () => this.reset(),
      () => this.openSettings(),
      () => this.setVisible(false),
    );
    this.panel.bindHistory(() => this.openHistory());
    this.panel.bindComposer(
      (text) => this.submitText(text),
      () => this.runner?.stop(),
    );

    // AgentRunner 负责「面板 → agent → 服务端执行命令」这条链路。
    // 终端本身是纯终端：输入只进 shell，AI 只从面板输入框接收请求。
    this.runner = new AgentRunner({
      base,
      getSid,
      getTargetLabel: this.deps.getTargetLabel,
      getConsentScope: () => {
        const c=this.cfg;
        if (!this.store || !c || this.acceptedScope!==this.scope(c)) return undefined;
        return {protocol:c.protocol ?? 'openai',baseUrl:c.baseUrl,model:c.model,includeContext:c.includeContext};
      },
      panel: this.panel,
      onState: (state) => {
        this.setLauncherState(state);
        onState(state);
      },
    });

    this.bindSettingsUi(settingsEl);
    this.bindHistoryUi();
    await this.refreshConfig();
    // 上次关页面时正在聊的会话，重新打开后接着显示（不必再问一遍）。
    void this.runner?.restoreLast();
    void panelRoot;
  }

  // A stalled management request must not lock the editor indefinitely. Include
  // response-body reads in the deadline; never automatically retry a write.
  private settingsRequest<T>(path: 'config' | 'memory' | 'audit', patch?: object): Promise<T> {
    return withRequestTimeout(async signal => {
      const res = await fetch(`${this.deps.base}api/ai/${path}`, {
        credentials: 'same-origin',
        signal,
        ...(patch ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(patch) } : {}),
      });
      const json = await res.json().catch(() => null);
      if (!res.ok || !json?.ok) throw new Error(json?.error ?? `HTTP ${res.status}`);
      return json.data as T;
    }, 15_000);
  }

  /** 拉一次 AI 配置（面板状态与是否可用都依赖它）。 */
  private async refreshConfig(): Promise<boolean> {
    const read = ++this.configRead;
    try {
      const cfg = await this.settingsRequest<AiPublicConfig>('config');
      if (read !== this.configRead || !cfg) return false;
      this.applyConfig(cfg);
      return true;
    } catch {
      return false;
    }
  }

  private applyConfig(cfg: AiPublicConfig): void {
    this.cfg = cfg;
    this.runner?.setReadOnly(this.store || cfg.readOnly === true);
    const help = document.getElementById('ai-help-policy'), retention = document.getElementById('ai-history-retention');
    if (this.store) {
      if (help) help.textContent='商店版助手只提供分析和建议，不能代你执行命令。终端仍由你手动操作。';
      if (retention) retention.textContent='仅列出本次应用运行期间的对话，应用重启后清空。';
    }
    this.panel.setModel(cfg.model);
    this.panel.setReady(Boolean(cfg.enabled && cfg.hasKey));
  }

  setVisible(visible: boolean): void {
    const launcher = document.getElementById('ai-launcher');
    const returnFocus = !visible && this.deps.panelRoot.contains(document.activeElement);
    this.panel.setVisible(visible);
    if (launcher) {
      launcher.hidden = visible;
      launcher.setAttribute('aria-expanded', String(visible));
    }
    if (visible) this.panel.focusInput();
    else if (returnFocus) launcher?.focus();
  }

  /** 任务进行时，右下角的圆点呈呼吸动效。 */
  private setLauncherState(state: 'idle' | 'running'): void {
    const launcher = document.getElementById('ai-launcher');
    if (launcher) launcher.dataset.state = state;
  }

  toggle(): void {
    this.setVisible(!this.panel.visible);
  }

  submitText(text: string): void {
    if (this.store && this.cfg?.enabled && this.cfg?.hasKey &&
      (this.cfg.aiPolicy !== 'readOnly' || this.cfg.readOnly !== true || this.acceptedScope!==this.scope(this.cfg))) {
      this.setVisible(true); this.panel.addNotice('请先在设置中核对数据去向并保存同意。本条问题尚未发送。'); this.openSettings(); return;
    }
    if (!this.cfg?.enabled || !this.cfg?.hasKey) {
      this.setVisible(true);
      this.deps.onBlocked('AI 尚未启用或未配置 API Key。按 Ctrl+Alt+A 打开设置。');
      this.openSettings();
      return;
    }
    this.setVisible(true);
    void this.runner?.run(text);
  }

  stop(): void {
    this.runner?.stop();
  }

  reset(): void {
    this.runner?.stop();
    this.runner?.reset();
    this.panel.reset();
    this.panel.focusInput();
  }

  /** 打开「聊天记录」：列出服务端保存的所有会话。 */
  openHistory(): void {
    const el = this.deps.historyEl;
    if (!el || el.open) return;
    this.disarmHistoryClear();
    this.bindHistoryUi();
    void this.renderHistoryList();
    if (typeof el.showModal === 'function') {
      el.showModal();
    } else {
      el.setAttribute('open', '');
    }
  }

  private bindHistoryUi(): void {
    const el = this.deps.historyEl;
    if (!el || el.dataset.bound === '1') return;
    el.dataset.bound = '1';
    el.addEventListener('cancel', () => { this.invalidateHistoryDetail(); this.disarmHistoryClear(); });
    document.getElementById('ai-history-close')?.addEventListener('click', () => {
      this.closeHistory();
    });
    const clearBtn = document.getElementById(
      'ai-history-clear',
    ) as HTMLButtonElement | null;
    clearBtn?.addEventListener('click', () => {
      // 清空不可恢复：第一次点只是「上膛」，4 秒内再点一次才真的清。
      if (this.clearingHistory) return;
      if (!this.clearArmTimer) {
        clearBtn.dataset.armed = '1';
        clearBtn.textContent = '再点一次确认清空';
        this.clearArmTimer = window.setTimeout(() => this.disarmHistoryClear(), 4000);
        return;
      }
      this.disarmHistoryClear();
      void this.clearHistory();
    });
    el.addEventListener('click', (e) => {
      // 点遮罩关闭
      if (e.target === el) this.closeHistory();
    });
  }

  private disarmHistoryClear(): void {
    window.clearTimeout(this.clearArmTimer);
    this.clearArmTimer = 0;
    const button = document.getElementById('ai-history-clear');
    if (button) {
      delete button.dataset.armed;
      button.textContent = '清空全部记录';
    }
  }

  private invalidateHistoryDetail(): void {
    this.historyRequest += 1;
    this.openingConversation = '';
  }

  private closeHistory(): void {
    this.disarmHistoryClear();
    this.invalidateHistoryDetail();
    const el = this.deps.historyEl;
    if (!el) return;
    if (typeof el.close === 'function') el.close();
    else el.removeAttribute('open');
  }

  /** 渲染会话列表。 */
  private async renderHistoryList(): Promise<void> {
    const listEl = document.getElementById('ai-history-list');
    const statusEl = document.getElementById('ai-history-status');
    if (!listEl) return;
    if (statusEl) {
      statusEl.textContent = '加载中…';
      statusEl.className = 'ai-cfg-status';
    }
    const request = ++this.listRequest;
    const items = await listConversations(this.deps.base);
    if (request !== this.listRequest) return;
    if (!items) {
      if (statusEl) statusEl.textContent = '聊天记录加载失败，请稍后重试。';
      return;
    }
    listEl.replaceChildren();
    if (statusEl) {
      statusEl.textContent = items.length ? '' : '还没有聊天记录。';
      statusEl.className = 'ai-cfg-status';
    }
    for (const item of items) {
      listEl.append(this.renderHistoryRow(item));
    }
  }

  private renderHistoryRow(item: ConversationSummary): HTMLElement {
    const row = document.createElement('div');
    row.className = 'ai-history-item';
    row.setAttribute('role', 'listitem');
    // 当前正在聊的那条高亮
    if (this.runner?.conversationId === item.id) row.dataset.active = '1';

    const open = document.createElement('button');
    open.type = 'button';
    open.className = 'ai-history-open';
    open.title = '打开这段对话继续聊';

    const title = document.createElement('span');
    title.className = 'ai-history-title';
    title.textContent = item.title || '（未命名对话）';

    const meta = document.createElement('span');
    meta.className = 'ai-history-meta';
    meta.textContent = `${formatTime(item.updatedAt)} · ${item.turns} 轮`;

    const preview = document.createElement('span');
    preview.className = 'ai-history-preview';
    preview.textContent = item.preview;

    open.append(title, meta, preview);
    open.addEventListener('click', () => {
      void this.openConversation(item.id);
    });

    const del = document.createElement('button');
    del.type = 'button';
    del.className = 'ai-history-delete';
    del.title = '删除这条记录';
    del.setAttribute('aria-label', '删除');
    del.innerHTML =
      '<svg viewBox="0 0 16 16" width="13" height="13" aria-hidden="true"><path d="M4.2 4.2l7.6 7.6M11.8 4.2l-7.6 7.6" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/></svg>';
    del.addEventListener('click', async (e) => {
      e.stopPropagation();
      del.disabled = true;
      const revision = this.runner?.conversationRevision;
      const ok = await deleteConversation(this.deps.base, item.id);
      if (ok) {
        if (this.openingConversation === item.id) this.invalidateHistoryDetail();
        if (this.runner?.conversationId === item.id && this.runner.conversationRevision === revision) {
          // 删掉的是当前正在聊的 → 面板一起清掉，避免继续往一条不存在的记录里写
          this.runner.forgetConversation();
          this.panel.reset();
          this.panel.addNotice('这条聊天记录已删除。');
        }
        void this.renderHistoryList();
      } else {
        del.disabled = false;
        const status = document.getElementById('ai-history-status');
        if (status && row.isConnected) {
          status.textContent = '未确认删除结果，请刷新列表核实。';
          status.className = 'ai-cfg-status err';
        }
      }
    });

    row.append(open, del);
    return row;
  }

  /** 打开某条历史会话：回显到面板，并把会话 id 设为当前会话。 */
  private async openConversation(id: string): Promise<void> {
    const request = ++this.historyRequest;
    this.openingConversation = id;
    const conv = await getConversation(this.deps.base, id);
    if (request !== this.historyRequest) return;
    this.openingConversation = '';
    if (!conv) {
      const statusEl = document.getElementById('ai-history-status');
      if (statusEl) {
        statusEl.textContent =
          conv === null ? '这条记录已经不存在了。' : '加载失败，请稍后再试。';
        statusEl.className = 'ai-cfg-status err';
      }
      if (conv === null) void this.renderHistoryList();
      return;
    }
    this.runner?.stop();
    this.runner?.openConversation(conv);
    this.setVisible(true);
    this.panel.focusInput();
    this.closeHistory();
  }

  /** 清空全部聊天记录。 */
  private async clearHistory(): Promise<void> {
    if (this.clearingHistory) return;
    this.clearingHistory = true;
    const revision = this.runner?.conversationRevision;
    this.invalidateHistoryDetail();
    const button = document.getElementById('ai-history-clear') as HTMLButtonElement;
    const list = document.getElementById('ai-history-list')!;
    button.disabled = list.inert = true;
    const statusEl = document.getElementById('ai-history-status');
    if (statusEl) {
      statusEl.textContent = '';
      statusEl.className = 'ai-cfg-status';
    }
    const ok = await clearConversations(this.deps.base);
    this.clearingHistory = button.disabled = list.inert = false;
    if (!ok) {
      if (statusEl) {
        statusEl.textContent = '未确认清空结果，请刷新列表核实。';
        statusEl.className = 'ai-cfg-status err';
      }
      return;
    }
    // The DELETE may have already committed while its response was delayed.
    // Never stop/reset a *later* turn (even if its conversation id matches).
    if (this.runner && this.runner.conversationRevision === revision) {
      this.runner.forgetConversation();
      this.panel.reset();
      this.panel.addNotice('聊天记录已清空。');
    }
    if (this.deps.historyEl?.open) void this.renderHistoryList();
  }

  openSettings(): void {
    const el = this.deps.settingsEl;
    if (!el || el.open) return;
    const memory = el.querySelector<HTMLTextAreaElement>('#ai-cfg-memory-text')!;
    memory.disabled = true;
    memory.value = '';
    memory.placeholder = '正在读取长期记忆…';
    const session = ++this.settingsSession;
    const audit = el.querySelector<HTMLDetailsElement>('#ai-audit');
    if (audit) audit.open = false;
    document.getElementById('ai-audit-list')?.replaceChildren();
    document.getElementById('ai-audit-status')?.replaceChildren();
    this.setSettingsLocked(true);
    this.settingsStatus('正在读取设置…');
    this.bindWindowHint();
    if (typeof el.showModal === 'function') {
      el.showModal();
    } else {
      el.setAttribute('open', '');
    }
    // 先把最新配置拉回来，再回填表单。
    // 只 refresh 不回填的话，用户看到的永远是空表单。
    void (async () => {
      // Reopening during a committed write waits for that transaction before taking a new
      // snapshot. A failed GET must not turn the previous cached form into writable defaults.
      if (this.pendingSettingsWrite) await this.pendingSettingsWrite;
      if (!this.currentSettings(session)) return;
      const loaded = await this.refreshConfig();
      if (!this.currentSettings(session)) return;
      if (!loaded) {
        this.settingsStatus('无法读取当前设置，请关闭后重试。', 'err');
        return;
      }
      this.fillAiSettings();
      this.setSettingsLocked(false);
    })();
  }

  private currentSettings(session: number): boolean {
    return session === this.settingsSession && !!this.deps.settingsEl?.open;
  }

  private settingsStatus(message: string, kind = ''): void {
    const status = document.getElementById('ai-cfg-status')!;
    status.textContent = message;
    status.className = 'ai-cfg-status' + (kind ? ' ' + kind : '');
  }

  // Keep Close/Escape usable while loading/saving; neither stale controls nor their
  // keyboard shortcuts may submit before the current form is ready.
  private setSettingsLocked(locked: boolean): void {
    for (const section of this.deps.settingsEl!.querySelectorAll<HTMLElement>('.ai-form, .ai-form-actions')) {
      section.inert = locked;
      section.setAttribute('aria-busy', String(locked));
    }
  }

  private canEditSettings(): boolean {
    const el = this.deps.settingsEl;
    return !!el?.open && !el.querySelector<HTMLElement>('.ai-form')!.inert;
  }

  private async writeSettings(write: (session: number) => Promise<void>): Promise<void> {
    if (!this.canEditSettings() || this.pendingSettingsWrite) return;
    const session = this.settingsSession;
    this.cancelProbe();
    this.setSettingsLocked(true);
    const pending = write(session);
    this.pendingSettingsWrite = pending;
    try {
      await pending;
    } finally {
      this.pendingSettingsWrite = null;
      if (this.currentSettings(session)) this.setSettingsLocked(false);
    }
  }

  private cancelProbe(): void {
    if (!this.probe && !this.probeReported) return;
    this.probe?.abort();
    this.probeReported = false;
    this.probe = null;
    (document.getElementById('ai-cfg-test') as HTMLButtonElement).disabled = false;
    this.settingsStatus('');
  }

  isVisible(): boolean {
    return this.panel.visible;
  }

  writeActiveInput(text: string): void {
    this.deps.sendRaw(text);
  }

  /** 设置弹窗的绑定（保存 / 测试连接 / 关闭 / 点遮罩关闭）。 */
  private bindSettingsUi(el: HTMLDialogElement | null): void {
    if (!el) return;
    for (const [id,kind] of [['ai-view-privacy','privacy'],['ai-view-terms','terms']] as const) {
      const b = el.querySelector<HTMLButtonElement>('#'+id);
      b?.addEventListener('click',()=>openBundledDocument(this.deps.base,kind,b));
    }
    const consent = el.querySelector<HTMLInputElement>('#ai-cfg-consent')!;
    for(const id of ['ai-cfg-protocol','ai-cfg-base','ai-cfg-model','ai-cfg-context']) {
      el.querySelector('#'+id)?.addEventListener('input',()=>{consent.checked=false; this.showConsentScope();});
      el.querySelector('#'+id)?.addEventListener('change',()=>{consent.checked=false; this.showConsentScope();});
    }
    consent.addEventListener('change',()=>{if(!consent.checked) this.acceptedScope='';});
    const auditBtn = el.querySelector<HTMLButtonElement>('#ai-audit-refresh')!;
    auditBtn.addEventListener('click', async () => {
      if (!this.canEditSettings() || auditBtn.disabled) return;
      const session = this.settingsSession;
      const status = el.querySelector<HTMLElement>('#ai-audit-status')!;
      const list = el.querySelector<HTMLOListElement>('#ai-audit-list')!;
      auditBtn.disabled = true;
      status.textContent = '正在读取…';
      list.replaceChildren();
      try {
        const data = await this.settingsRequest<{ events: {at:number; action:string; step?:number; exitCode?:number}[]; persistent:boolean }>('audit');
        if (!this.currentSettings(session)) return;
        if (!Array.isArray(data?.events)) throw new Error();
        const rows = data.events.slice(0, 128).map(event => {
          const row = document.createElement('li');
          const at = new Date(event.at);
          // Only render fields in the metadata schema. Never dump the raw response.
          row.textContent = (Number.isFinite(at.getTime()) ? at.toLocaleTimeString() : '时间未知')
            + ' · ' + (Object.prototype.hasOwnProperty.call(auditActionLabel, event.action) ? auditActionLabel[event.action] : '其他事件')
            + (Number.isSafeInteger(event.step) ? ' · 第 ' + (Number(event.step) + 1) + ' 步' : '')
            + (Number.isInteger(event.exitCode) ? ' · 退出码 ' + event.exitCode : '');
          return row;
        });
        list.replaceChildren(...rows);
        status.textContent = (rows.length ? '最近 ' + rows.length + ' 条' : '暂无事件') + (data.persistent ? ' · 已启用磁盘记录' : ' · 仅内存记录');
      } catch {
        if (this.currentSettings(session)) status.textContent = '无法读取记录，请检查服务版本与连接后重试。';
      } finally { auditBtn.disabled = false; }
    });
    el.addEventListener('cancel', () => { this.invalidateSettings(); });
    el.addEventListener('input', () => this.cancelProbe());
    el.addEventListener('change', () => this.cancelProbe());
    document.getElementById('ai-cfg-protocol')?.addEventListener('change', () => {
      this.updateProtocolUi(true);
      this.refreshReasoning(); this.showConsentScope();
    });
    for (const id of ['ai-cfg-model', 'ai-cfg-base']) {
      document.getElementById(id)?.addEventListener('input', () => this.refreshReasoning());
    }
    document.getElementById('ai-cfg-effort')?.addEventListener('change', () => this.refreshReasoning());
    const form = document.getElementById('ai-settings-form') as HTMLFormElement | null;
    form?.addEventListener('invalid', (event) => {
      const group = (event.target as HTMLElement).closest('details');
      if (group) group.open = true;
    }, true);
    form?.addEventListener('submit', (e) => {
      e.preventDefault();
      void this.writeSettings(session => this.saveSettingsUi(session));
    });
    document.getElementById('ai-cfg-clear-key')?.addEventListener('click', () => {
      void this.writeSettings(session => this.clearAiKeyUi(session));
    });
    document.getElementById('ai-cfg-test')?.addEventListener('click', () => {
      void this.testConnectionUi();
    });
    document.getElementById('ai-cfg-close')?.addEventListener('click', () => {
      this.closeSettingsUi();
    });
    el.addEventListener('click', (e) => {
      if (e.target === el) this.closeSettingsUi();
    });
  }

  /**
   * 「测试连接」：把表单里当前填的地址 / Key / 模型发一次最小请求。
   *
   * 不用先保存：很多人就是在「保存后 AI 没反应」这一步才发现地址或模型
   * 填错了，还要反复保存-打开面板-发消息才能定位问题。
   */
  private async testConnectionUi(): Promise<void> {
    const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
    const status = $('ai-cfg-status');
    const btn = $('ai-cfg-test') as HTMLButtonElement;
    if (!this.canEditSettings() || this.probe) return;
    const patch = this.providerFields();
    if (!patch || !this.checkConsent()) return;
    const probe = new AbortController();
    this.probe = probe;
    // The upstream probe is bounded to 20s, but the browser's connection to
    // the gateway (including response-body delivery) can stall independently.
    let timedOut = false;
    const deadline = window.setTimeout(() => {
      timedOut = true;
      probe.abort();
    }, 30_000);
    btn.disabled = true;
    status.textContent = '正在测试连接…';
    status.className = 'ai-cfg-status';
    try {
      const res = await fetch(`${this.deps.base}api/ai/test`, {
        signal: probe.signal,
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(this.store ? {...patch,externalProcessingConsent:true} : patch),
      });
      const json = await res.json().catch(() => null);
      if (this.probe !== probe) return;
      probe.signal.throwIfAborted();
      if (!res.ok || !json?.ok) throw new Error(String(json?.error ?? `HTTP ${res.status}`));
      const data = json.data as { latencyMs?: number; model?: string; limited?: boolean; warning?: string } | undefined;
      const detail = `（${data?.latencyMs ?? 0} ms，模型 ${data?.model ?? ''}）`;
      if (data?.limited) {
        status.textContent = `接口已响应${detail}，${data.warning || '尚未确认完整回复或工具调用'}`;
        status.className = 'ai-cfg-status warn';
      } else {
        status.textContent = `连接成功${detail}`;
        status.className = 'ai-cfg-status ok';
      }
    } catch (e) {
      if (this.probe !== probe) return;
      status.textContent = timedOut
        ? '连接测试超时，请检查网关和接口后重试。'
        : `连接失败：${(e as Error).message}`;
      status.className = 'ai-cfg-status err';
    } finally {
      window.clearTimeout(deadline);
      if (this.probe === probe) {
        this.probe = null;
        this.probeReported = true;
        btn.disabled = false;
      }
    }
  }

  /**
   * 「模型上下文」输入框改动时，本地先按同样公式预览一遍预算，
   * 不用等保存来回跑一趟（保存后仍以服务端返回的 derived 为准）。
   */
  private bindWindowHint(): void {
    const input = document.getElementById('ai-cfg-window') as HTMLInputElement | null;
    if (!input || input.dataset.bound === '1') return;
    input.dataset.bound = '1';
    const preview = (): void => {
      const w = Number(input.value) || 1000000;
      const chars = (pct: number): number => Math.round(((w * pct) / 100) * 3);
      const d = {
        contextChars: Math.min(Math.max(chars(60), 8000), 1_500_000),
        observeChars: Math.min(Math.max(chars(10), 4000), 120_000),
        memoryMaxChars: Math.min(Math.max(chars(8), 4000), 60_000),
        historyTurns: Math.min(Math.max(Math.round(chars(12) / 2000), 4), 40),
        maxSteps: w >= 800000 ? 64 : w >= 400000 ? 56 : w >= 200000 ? 48 : w >= 100000 ? 36 : w >= 32000 ? 24 : 16,
      };
      this.renderDerived({ ...(this.cfg as AiPublicConfig), derived: d });
    };
    input.addEventListener('input', preview);
  }

  /** 关闭设置窗（供自动化验证使用）。 */
  closeSettings(): void {
    this.closeSettingsUi();
  }

  private invalidateSettings(): void {
    this.settingsSession++;
    this.cancelProbe();
    (document.getElementById('ai-cfg-key') as HTMLInputElement).value = '';
  }

  private closeSettingsUi(): void {
    const el = this.deps.settingsEl;
    if (!el?.open) return;
    this.invalidateSettings();
    if (typeof el.close === 'function') el.close();
    else el.removeAttribute('open');
  }

  /**
   * 保存设置。
   *
   * 字段 id 必须和 index.html 里的表单一一对应：
   * 接口地址是 `ai-cfg-base`（不是 `ai-cfg-url`）——写错的话会传空串，
   * 服务端整包拒绝，用户看到的就是「模型保存不了」。
   */
  private async saveSettingsUi(session: number): Promise<void> {
    const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
    const status = $('ai-cfg-status');
    const provider = this.providerFields();
    const enabled = ($('ai-cfg-enabled') as HTMLInputElement).checked;
    const context = ($('ai-cfg-context') as HTMLInputElement).checked;
    if (!provider || (enabled && !this.checkConsent())) return;
    const confirmedScope = this.store && enabled ? this.scope({baseUrl:provider.baseUrl,model:provider.model,
      protocol:this.protocol(),includeContext:context}) : '';
    const patch: Record<string, unknown> = {
      ...provider,
      enabled,
      ...(this.store ? {externalProcessingConsent:enabled} : {}),
      ...(typeof this.cfg?.readOnly === 'boolean'
        ? { readOnly: ($('ai-cfg-readonly') as HTMLInputElement).checked } : {}),
      ...(provider.protocol === 'openai' ? {
        temperature: Number(($('ai-cfg-temp') as HTMLInputElement).value),
        reasoningEffort: ($('ai-cfg-effort') as HTMLSelectElement).value,
      } : {}),
      maxTokens: Number(($('ai-cfg-tokens') as HTMLInputElement).value),
      includeContext: ($('ai-cfg-context') as HTMLInputElement).checked,
      stream: ($('ai-cfg-stream') as HTMLInputElement).checked,
      contextWindow: Number(($('ai-cfg-window') as HTMLInputElement).value),
      memoryEnabled: !this.store && ($('ai-cfg-memory') as HTMLInputElement).checked,
    };
    const memory = $('ai-cfg-memory-text') as HTMLTextAreaElement;
    const changedMemory = !this.store && !memory.disabled && memory.value !== memory.defaultValue ? memory.value : undefined;
    status.textContent = '保存中…';
    status.className = 'ai-cfg-status';
    try {
      // The server returns its sanitized configuration. Always write the memory
      // captured at submit, never another opening's draft after an await.
      this.applyConfig(await this.settingsRequest<AiPublicConfig>('config', patch));
      this.acceptedScope = confirmedScope;
      if (changedMemory !== undefined) {
        try {
          await this.settingsRequest('memory', { text: changedMemory });
        } catch {
          throw new Error('模型设置已保存，长期记忆保存未确认，请重试。');
        }
      }
      if (!this.currentSettings(session)) return;
      status.textContent = '已保存';
      status.className = 'ai-cfg-status ok';
      this.closeSettingsUi();
    } catch (e) {
      if (!this.currentSettings(session)) {
        this.panel.addNotice('设置保存未完成：' + (e as Error).message, 'error');
        return;
      }
      status.textContent = (e as Error).message;
      status.className = 'ai-cfg-status err';
    }
  }

  private protocol(): ApiProtocol {
    return (document.getElementById('ai-cfg-protocol') as HTMLSelectElement).value === 'anthropic'
      ? 'anthropic' : 'openai';
  }

  /** Identical protocol, address, model and credential scope for Test and Save. */
  private providerFields(): Record<string, string> | undefined {
    const val = (id: string) => (document.getElementById(id) as HTMLInputElement).value.trim();
    const protocol = this.protocol();
    const baseUrl = val('ai-cfg-base'), model = val('ai-cfg-model'), apiKey = val('ai-cfg-key');
    const switched = this.cfg?.hasKey && protocol !== (this.cfg.protocol ?? 'openai');
    if (!baseUrl || !model || (switched && !apiKey)) {
      const status = document.getElementById('ai-cfg-status')!;
      status.className = 'ai-cfg-status err';
      status.textContent = !baseUrl || !model ? '请填写接口地址和服务商提供的模型 ID。'
        : '切换接口协议后请重新填写 API Key，不会复用之前的凭据。';
      return;
    }
    return { protocol, baseUrl, model, ...(apiKey ? { apiKey } : {}) };
  }

  private updateProtocolUi(changed: boolean): void {
    const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
    const native = this.protocol() === 'anthropic';
    const base = $<HTMLInputElement>('ai-cfg-base'), model = $<HTMLInputElement>('ai-cfg-model');
    const key = $<HTMLInputElement>('ai-cfg-key');
    // Switching an official default may prefill the other official endpoint,
    // but never rewrite a user's gateway or carry a typed secret into a new protocol.
    if (changed) {
      key.value = '';
      if (native && /^https:\/\/api\.deepseek\.com(?:\/v1)?\/?$/i.test(base.value)) {
        base.value = 'https://api.anthropic.com'; model.value = '';
      } else if (!native && /^https:\/\/api\.anthropic\.com(?:\/v1(?:\/messages)?)?\/?$/i.test(base.value)) {
        base.value = 'https://api.deepseek.com'; model.value = 'deepseek-flash';
      }
    }
    const newScope = this.cfg?.hasKey && this.protocol() !== (this.cfg.protocol ?? 'openai');
    key.placeholder = newScope ? '不同协议需要重新填写 Key'
      : this.cfg?.hasKey ? `已配置（${this.cfg.keyMask}），留空不修改` : native ? 'sk-ant-…' : 'sk-…';
    $('ai-cfg-key-hint').textContent = newScope ? '不会将已保存的 Key 用于另一个协议。'
      : this.cfg?.hasKey ? `当前 Key：${this.cfg.keyMask}。更换接口地址或协议时需重新填写。`
      : '保存在服务端，不会回传到浏览器';
    if (this.store) {
      if (!newScope && this.cfg?.hasKey) key.placeholder='本次运行已配置；留空不修改';
      $('ai-cfg-key-hint').textContent='接口设置与密钥只在本次应用运行中保留，不回显。重启或更换接口后需重新填写密钥。';
    }
    base.placeholder = native ? 'https://api.anthropic.com' : 'https://api.deepseek.com';
    model.placeholder = native ? '填写服务商提供的 Claude 模型 ID' : 'deepseek-flash';
    $('ai-cfg-models').replaceChildren(...(native ? [] : ['deepseek-flash','deepseek-v4-pro']).map(n => new Option(n,n)));
    $('ai-cfg-base-hint').textContent = native
      ? '原生端点为 /v1/messages。可以填写服务根地址、/v1 或完整 Messages 地址。'
      : '末尾的 /chat/completions 会自动补上。';
    $('ai-cfg-openai-params').hidden = native;
    $('ai-cfg-native-params').hidden = !native;
  }

  private refreshReasoning(saved?: string): void {
    const model = (document.getElementById('ai-cfg-model') as HTMLInputElement).value.trim();
    const base = (document.getElementById('ai-cfg-base') as HTMLInputElement).value.trim();
    const select = document.getElementById('ai-cfg-effort') as HTMLSelectElement;
    const temperature = document.getElementById('ai-cfg-temp') as HTMLInputElement;
    if (this.protocol() === 'anthropic') {
      select.disabled = temperature.disabled = true;
      document.getElementById('ai-cfg-model-hint')!.hidden = true;
      return;
    }
    select.disabled = false;
    const { choices, value, ignoreTemperature } = reasoningOptions(model, saved ?? select.value);
    const profile = choices.map(([id]) => id).join(',');
    if (select.dataset.profile !== profile) {
      select.replaceChildren(...choices.map(([id, label]) => new Option(label, id)));
      select.dataset.profile = profile;
    }
    select.value = value;
    temperature.disabled = ignoreTemperature;
    document.getElementById('ai-cfg-temp-hint')!.hidden = !ignoreTemperature;
    document.getElementById('ai-cfg-model-hint')!.hidden = !(
      /^https?:\/\/api\.deepseek\.com(?:\/|$)/i.test(base) && /^deepseek-(chat|reasoner)$/i.test(model)
    );
  }

  /** 填表（打开设置窗时调用）。 */
  private fillAiSettings(): void {
    const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
    const cfg = this.cfg;
    if (!cfg) {
      $('ai-cfg-status').textContent = '无法读取配置';
      $('ai-cfg-status').className = 'ai-cfg-status err';
      return;
    }
    ($('ai-cfg-enabled') as HTMLInputElement).checked = cfg.enabled;
    const readOnly = $('ai-cfg-readonly') as HTMLInputElement;
    readOnly.checked = cfg.readOnly === true;
    readOnly.disabled = typeof cfg.readOnly !== 'boolean';
    $('ai-cfg-readonly-help').textContent = readOnly.disabled ? '此服务端未报告只读模式，请升级到配套的 AI 版安装包。' :
      '只限制 AI 命令，不影响手动终端或已经运行的命令。终端输出是否发送给模型，由「上下文与记忆」另行设置。';
    const disclosure = $('ai-disclosure');
    disclosure.hidden = !this.store;
    if (this.store) {
      readOnly.disabled = true; readOnly.closest('label')!.hidden = true;
      $('ai-store-policy').hidden = !(cfg.aiPolicy === 'readOnly' && readOnly.checked);
      $('ai-cfg-readonly-help').textContent = cfg.aiPolicy === 'readOnly' && readOnly.checked ?
        '商店版固定为只读。助手可分析问题，但不能执行命令；不限制你手动输入。' : '未取得预期的只读策略，请核实安装包版本。';
      ($('ai-cfg-consent') as HTMLInputElement).checked = this.acceptedScope === this.scope(cfg);
      $('ai-audit').hidden = true;
      $('ai-context-summary').textContent = '终端上下文';
      $('ai-cfg-memory').closest('label')!.hidden = true;
      $('ai-cfg-memory-text').closest('label')!.hidden = true;
      if (!STORE_BUILD) { $('ai-view-privacy').hidden = true; $('ai-view-terms').hidden = true; }
    }
    ($('ai-cfg-protocol') as HTMLSelectElement).value = cfg.protocol ?? 'openai';
    ($('ai-cfg-base') as HTMLInputElement).value = cfg.baseUrl;
    ($('ai-cfg-key') as HTMLInputElement).value = '';
    ($('ai-cfg-model') as HTMLInputElement).value = cfg.model;
    ($('ai-cfg-temp') as HTMLInputElement).value = String(cfg.temperature);
    this.updateProtocolUi(false);
    this.refreshReasoning(cfg.reasoningEffort ?? '');
    ($('ai-cfg-tokens') as HTMLInputElement).value = String(cfg.maxTokens);
    ($('ai-cfg-context') as HTMLInputElement).checked = cfg.includeContext;
    this.showConsentScope();
    ($('ai-cfg-stream') as HTMLInputElement).checked = cfg.stream;
    ($('ai-cfg-window') as HTMLInputElement).value = String(cfg.contextWindow ?? 1000000);
    ($('ai-cfg-memory') as HTMLInputElement).checked = cfg.memoryEnabled ?? true;
    this.renderDerived(cfg);
    $('ai-cfg-derived').hidden = this.store;
    if (!this.store) void this.loadMemoryText();
    $('ai-cfg-clear-key').hidden = !cfg.hasKey;
    const status = $('ai-cfg-status');
    status.textContent = '';
    status.className = 'ai-cfg-status';
  }

  /**
   * 渲染「按模型上下文自动分配」的只读预算。
   *
   * 这些数字以前是一堆可编辑输入框（终端上下文长度、步数上限、记忆容量…），
   * 用户很容易配出「窗口 200k、上下文 6k」这种畸形组合。现在只在后端
   * 按 contextWindow 的比例算一次，前端原样展示。
   */
  private renderDerived(cfg: AiPublicConfig | null): void {
    const el = document.getElementById('ai-cfg-derived');
    if (!el || !cfg) return;
    const d = cfg.derived;
    // 中文习惯：上万用「万」，几千用「k」，避免出现「1500k 字符」这种别扭写法
    const fmt = (n: number): string => {
      if (n >= 100_000) return `${(n / 10_000).toFixed(n >= 1_000_000 ? 0 : 1)} 万`;
      if (n >= 1_000) return `${(n / 1_000).toFixed(n >= 10_000 ? 0 : 1)}k`;
      return String(n);
    };
    if (!d) {
      el.textContent = '按模型上下文自动分配：终端上下文 60%、长期记忆 8%、对话 12%、单条命令输出 10%。';
      return;
    }
    el.innerHTML =
      '<span class="ai-derived-title">按模型上下文自动分配（只读）</span>' +
      `<span>终端上下文 <b>${fmt(d.contextChars)}</b> 字符</span>` +
      `<span>单条命令输出 <b>${fmt(d.observeChars)}</b> 字符</span>` +
      `<span>长期记忆 <b>${fmt(d.memoryMaxChars)}</b> 字符</span>` +
      `<span>对话历史 <b>${d.historyTurns}</b> 轮</span>` +
      `<span>单次任务 <b>${d.maxSteps}</b> 步</span>`;
  }

  /** 读取长期记忆内容，填进文本框。 */
  private async loadMemoryText(): Promise<void> {
    const el = document.getElementById('ai-cfg-memory-text') as HTMLTextAreaElement | null;
    if (!el) return;
    const session = this.settingsSession;
    el.disabled = true;
    try {
      const data = await this.settingsRequest<{ text: string }>('memory');
      if (!this.currentSettings(session)) return;
      el.value = String(data?.text ?? '');
      el.defaultValue = el.value;
      el.placeholder = 'AI 记下的要点，可直接编辑';
      el.disabled = false;
    } catch {
      if (!this.currentSettings(session)) return;
      el.value = '';
      el.placeholder = '读取失败，请重新打开设置后再编辑。';
    }
  }

  /** 清除 API Key。 */
  private async clearAiKeyUi(session: number): Promise<void> {
    const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
    const status = $('ai-cfg-status');
    try {
      this.applyConfig(await this.settingsRequest<AiPublicConfig>('config', this.store ? {apiKey:'-',enabled:false} : {apiKey:'-'}));
      if (this.store) this.acceptedScope='';
      if (!this.currentSettings(session)) return;
      ($('ai-cfg-key') as HTMLInputElement).value = '';
      $('ai-cfg-clear-key').hidden = true;
      this.updateProtocolUi(false);
      status.textContent = 'Key 已清除';
      status.className = 'ai-cfg-status ok';
    } catch (e) {
      if (!this.currentSettings(session)) {
        this.panel.addNotice('清除 Key 未确认：' + (e as Error).message, 'error');
        return;
      }
      status.textContent = (e as Error).message;
      status.className = 'ai-cfg-status err';
    }
  }
}

/**
 * 创建 AI 版桥接。
 *
 * AI 版的 DOM（面板容器、设置弹窗）由本模块自己定位，
 * app.ts 里不会出现任何 AI 相关的 id 字符串。
 */
export function createAiBridge(
  deps: Omit<AiBridgeDeps, 'panelRoot' | 'settingsEl'>,
): AiBridge {
  const located = AiBridgeImpl.locate();
  return new AiBridgeImpl({ ...deps, ...located });
}

/** AI 版默认桥接（构造前用）。 */
export const AI_BRIDGE: AiBridge = {
  enabled: true,
  visible: false,
  async init() {},
  setVisible() {},
  toggle() {},
  submitText() {},
  stop() {},
  reset() {},
  openSettings() {},
  closeSettings() {},
  isVisible: () => false,
  writeActiveInput() {},
};
