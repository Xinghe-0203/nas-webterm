import { executionInfo, showAccess, STORE_BUILD } from './store-access';
import { apiFetch as fetch } from './browser-proof';
import { ClipboardPanel, copyText } from './clipboard';
import { openPersistentWorkspace } from './persistent-workspace';
import { openSupportTools } from './support-tools';
import { WorkspaceTools, safeLabel, type ShortcutAction } from './workspace-tools';
import { TouchKeys } from './touch-keys';
import { withRequestTimeout } from './requestTimeout';
import { TerminalSession, type ConnState } from './terminal';
import { AI_BRIDGE, createAiBridge } from './variant-bridge';
import type { AiBridge } from './ai/bridge';

interface Tab {
  group: string;
  alias: string;
  id: number;
  session: TerminalSession;
  el: HTMLElement;
  panel: HTMLElement;
  titleEl: HTMLElement;
  dotEl: HTMLElement;
  title: string;
  cmd: string | null;
  /** 服务端 PTY 的进程号（状态栏显示用） */
  pid: number | null;
}

interface PersistedTab {
  group?: string;
  alias?: string;
  sid: string | null;
  cmd: string | null;
  title: string;
}

/** 服务端 /api/sessions 返回的会话信息。 */
interface SessionInfo {
  id: string;
  shell: string;
  cwd: string;
  pid: number | null;
  cols: number;
  rows: number;
  clients: number;
  alive: boolean;
  alt_screen: boolean;
  /** 会话已运行的秒数（服务端 elapsed，不是 Unix 时间戳）。 */
  created: number;
}

const STORAGE_KEY = 'nas-webterm.tabs.v1';
const BLANK_KEY = 'nas-webterm.blank';
const THEME_KEY = 'nas-webterm.theme';
const FONT_KEY = 'nas-webterm.fontSize';
/** 会话列表轮询间隔：保证别的设备新开的会话能自动出现在本窗口的标签栏。 */
const SESSION_SYNC_MS = 2500;
const SESSION_REQUEST_TIMEOUT_MS = 8_000;
const FONT_MIN = 9;
const FONT_MAX = 28;

export interface AppOptions {
  base: string;
  fontSize?: number;
  startupCommand?: string;
}

export class App {
  private base: string;
  private fontSize: number;
  /** 初始字号：Ctrl+0 复位到这里（而不是写死的 14） */
  private initialFontSize: number;
  private startupCommand: string;
  private tabs: Tab[] = [];
  private activeIndex = -1;
  private seq = 0;
  private persistTimer: number | null = null;
  private maxSessions = 0;
  private shell = '';
  private terminalAccountLabel = '';
  private access = executionInfo({});
  private cwd = '';
  /** 会话列表轮询定时器。 */
  private syncTimer: number | null = null;
  /** 正在同步会话列表，避免定时器重入。 */
  private syncing = false;
  // 从页面加载时保留顺序，直到第一份有效快照到达。短暂断网不是空会话表。
  private startupTabs: PersistedTab[] | null = this.restore();
  /** 正在关闭的会话 id：避免 DELETE 还没返回时轮询又把标签页加回来。 */
  private closingSids = new Set<string>();
  /** 当前服务端会话快照，状态栏显示 cwd / 连接数用。 */
  private sessionMeta = new Map<string, SessionInfo>();

  /**
   * AI 桥接。普通版是空实现（bridge-null.ts），AI 版是真实现。
   * 终端主体只认这个接口，不认识任何 AI 细节。
   */
  private ai: AiBridge = AI_BRIDGE;
  /** 状态栏临时提示的定时器 */
  private noticeTimer: number | null = null;
  private clipboard = new ClipboardPanel(() => this.activeSession());

  private tabstrip = document.getElementById('tabstrip') as HTMLElement;
  private panes = document.getElementById('panes') as HTMLElement;
  private touchKeys = new TouchKeys(this.panes);
  private connEl = document.getElementById('conn') as HTMLElement;
  private menuEl = document.getElementById('menu') as HTMLElement;
  private statEls = {
    shell: document.getElementById('stat-shell'),
    cwd: document.getElementById('stat-cwd'),
    size: document.getElementById('stat-size'),
    font: document.getElementById('stat-font'),
    session: document.getElementById('stat-session'),
  };

  /** 终端搜索栏（Ctrl+Shift+F，作用于当前活动标签页）。 */
  private searchEl = document.getElementById('searchbar') as HTMLElement;
  private searchToggle = document.getElementById('search-toggle') as HTMLButtonElement;
  private searchResult = document.getElementById('search-result') as HTMLElement;
  private searchInput = document.getElementById('search-input') as HTMLInputElement;

  private searchTimer: number | undefined;
  private splitIds: [number, number] | null = null;
  private workspace = new WorkspaceTools({
    entries: () => this.tabs.map(({id, title, group, alias}) => ({id, title, group, alias})),
    activeId: () => this.tabs[this.activeIndex]?.id ?? -1,
    identity: () => {
      const t = this.tabs[this.activeIndex];
      return t?.session.sid && t.session.connState === 'online' && !t.session.isExited ? t.id + ':' + t.session.sid : '';
    },
    organize: (id, group, alias) => {
      const t = this.tabs.find(t => t.id === id); if (!t) return;
      t.group = group; t.alias = alias; this.setTitle(id, t.title);
    },
    select: id => this.activate(this.tabs.findIndex(t => t.id === id)),
    split: id => {
      const active = this.tabs[this.activeIndex]; if (!active || active.id === id || !this.tabs.some(t => t.id === id)) return;
      this.splitIds = [active.id, id]; this.activate(this.activeIndex);
    },
    unsplit: () => { this.splitIds = null; this.activate(this.activeIndex); },
    isSplit: () => this.splitIds !== null,
    stage: text => this.clipboard.open('请核对目标终端和文本，点击发送只粘贴文本，不附加回车。', text),
    shortcutsChanged: () => this.refreshShortcutLabels(),
  });

  private refreshShortcutLabels(): void {
    for (const key of document.querySelectorAll<HTMLElement>('[data-ws-action]')) {
      const action = key.dataset.wsAction as ShortcutAction;
      const binding = this.workspace.shortcut(action);
      key.replaceChildren(...(binding || '已关闭').split('+').map(label => {
        const kbd = document.createElement('kbd'); kbd.textContent = label; return kbd;
      }));
    }
    for (const [id, title, action] of [['newtab', '新建标签页', 'new'], ['search-toggle', '搜索终端', 'find']] as const) {
      const button = document.getElementById(id);
      if (button) button.title = title + (this.workspace.shortcut(action) ? '（' + this.workspace.shortcut(action) + '）' : '');
    }
  }

  constructor(opts: AppOptions) {
    this.base = opts.base;
    this.fontSize = this.readSavedFontSize(opts.fontSize ?? 14);
    this.initialFontSize = opts.fontSize ?? 14;
    this.startupCommand = opts.startupCommand ?? '';
  }

  start(): void {
    // 先把主题应用到 <html>，避免终端/标签栏出现一帧旧配色
    this.applyTheme(this.readSavedTheme(), false);
    this.refreshShortcutLabels();
    this.bindGlobalEvents();
    // 暴露给自动化验证脚本（页面本身仅管理员可见）
    (window as unknown as { __webterm__?: App }).__webterm__ = this;
    this.setInitialStatus('loading');
    void this.loadServerConfig();
    this.startSessionSync();
    void this.syncSessions();
    void this.initAi();
  }

    // ------------------------------------------------------------------ AI

  /**
   * 初始化 AI 桥接。
   *
   * 普通版这里是空实现（bridge-null.ts）：没有面板、不读配置、不拦输入。
   * AI 版才是真实现（bridge-ai.ts）。
   */
  private async initAi(): Promise<void> {
    // AI 版：这里拿到真实现（面板 DOM 由 bridge 自己去页面里找）；
    // 普通版：createAiBridge 是空实现，什么都不发生。
    this.ai = createAiBridge({
      base: this.base,
      getSid: () => this.tabs[this.activeIndex]?.session.sid ?? '',
      getTargetLabel: () => {
        const t = this.tabs[this.activeIndex];
        // An OSC title or startup command may contain secrets; never echo them into approvals.
        return t ? [t.alias || '终端 #' + t.id, this.terminalAccountLabel].filter(Boolean).join(' · ') : '';
      },
      sendRaw: (text: string) => this.writeActiveInput(text),
      onBlocked: (message: string) => {
        this.writeSystem(this.activeIndex, `\r\n\x1b[33m${message}\x1b[0m\r\n`);
      },
      onState: () => undefined,
    });
    // Set the initial state *before* any asynchronous configuration/restore.
    // A delayed reply must not close a panel the user has already opened.
    this.ai.setVisible(false);
    this.updateClipboardNotice();
    await this.ai.init();
  }

  /**
   * 粘贴调用次数：供自动化测试断言「一次按键只粘贴一次」。
   */
  pasteCallCount = 0;

  /** 打开 AI 设置窗（供自动化验证使用）。 */
  openAiSettings(): void {
    this.ai.openSettings();
  }

  /** 关闭 AI 设置窗（供自动化验证使用）。 */
  closeAiSettings(): void {
    this.ai.closeSettings();
  }

  /** 往当前活动标签页的 PTY 直接写输入（AI 执行命令时用）。 */
  private writeActiveInput(text: string): void {
    const tab = this.tabs[this.activeIndex];
    tab?.session.writeInput(text);
  }

  /**
   * 剪贴板可用性提示。
   *
   * 浏览器只在**安全上下文**（HTTPS / localhost）下提供 navigator.clipboard。
   * fnOS 默认用 http://<IP>:5666 访问，此时 navigator.clipboard 整个不存在，
   * Ctrl+Shift+V 读不到内容（Chrome 也禁止 execCommand('paste')）。
   * 这时给出明确提示，并指出 Ctrl+V（浏览器原生粘贴）任何环境下都能用。
   */
  private updateClipboardNotice(): void {
    const note = document.querySelector('[data-clipboard-note]');
    if (!note) return;
    const usable = !!(navigator.clipboard && navigator.clipboard.readText);
    (note as HTMLElement).hidden = usable;
  }

  // ------------------------------------------------------------------ 布局

  // ------------------------------------------------------------------ 启动

  /**
   * 启动流程：把服务端所有存活会话都恢复成标签页。
   *
   * 本地记录只提供标题、命令和顺序，不能证明 PTY 仍然存在。
   * 首次请求或失败后的重试都以同一份权威快照恢复；只附着存活 sid。
   */
  private restoreSessions(live: Map<string, SessionInfo>, restored: PersistedTab[]): void {
    // 1) 先按本浏览器上次的标签顺序恢复「服务端还活着」的会话。
    //    已经不存在的 sid 直接丢弃，不重新执行它的启动命令。
    const seen = new Set<string>();
    for (const t of restored) {
      if (!t.sid || !live.has(t.sid) || seen.has(t.sid)) continue;
      const tab = this.createTab(t.cmd, t.sid, t.title);
      tab.group = safeLabel(t.group, 40); tab.alias = safeLabel(t.alias, 60);
      this.setTitle(tab.id, tab.title);
      seen.add(t.sid);
    }

    // 2) 服务端所有存活会话都必须出现在标签栏里——不管它是哪个设备、
    //    哪个用户、哪个浏览器开的。这样旧窗口不会“隐身”在后台吃内存，
    //    用户可以像普通标签页一样直接关掉它。
    const sessions = Array.from(live.values()).sort((a, b) => a.created - b.created);
    for (const s of sessions) {
      if (seen.has(s.id)) continue;
      this.createTab(null, s.id, this.sessionTitle(s));
      seen.add(s.id);
    }

    // 3) 首次使用（没有任何会话、也没主动关光过）才自动开一个 shell。
    //    用户把最后一个标签页关掉后，刷新页面应该保持空白，而不是又偷偷
    //    建一个会话——这正是后台残留越积越多的来源。
    if (this.tabs.length === 0 && !this.readBlankFlag()) {
      this.createTab(this.defaultCommand());
    }

    if (this.activeSession()) return; // 用户已在等待期间打开了一个终端，不能再替换它的输入目标。
    if (this.tabs.length > 0) {
      const wanted = this.tabFromHash();
      const idx = wanted >= 0 ? wanted : 0;
      // Sessions can arrive after the user starts typing in a dialog/composer.
      this.activate(Math.min(idx, this.tabs.length - 1), document.activeElement === document.body);
    } else {
      this.showEmpty(true);
      this.updateStatusBar();
    }
  }

  // ------------------------------------------------------------------ 标签页

  /** 读取服务端配置（会话上限等），用于新建前的预检。 */
  private async loadServerConfig(): Promise<void> {
    try {
      const json = await withRequestTimeout(async signal => {
        const res = await fetch(`${this.base}api/config`, {signal, cache:'no-store'});
        if (!res.ok) throw new Error();
        return res.json();
      }, SESSION_REQUEST_TIMEOUT_MS);
      if (json?.ok) {
        this.startupCommand = String(json.data?.startupCommand ?? this.startupCommand);
        this.maxSessions = Number(json.data?.maxSessions ?? 0);
        this.shell = String(json.data?.shell ?? '');
        this.access = executionInfo(json.data ?? {});
        if (STORE_BUILD && ['nas-webterm','nas-webterm-ai'].includes(json.data?.appName)) {
          document.title = json.data.appName === 'nas-webterm' ? 'Nas终端' : 'Nas终端 AI';
        }
        this.terminalAccountLabel = this.access.account;
        const badge = document.getElementById('stat-account');
        if (badge) badge.textContent = this.access.restricted ? '应用专用 · ' + this.access.account : this.access.account || '未取得';
        this.cwd = String(json.data?.cwd ?? '');
        this.updateStatusBar();
      }
    } catch {
      /* 拿不到就不做上限预检 */
    }
  }

  /** 读取服务端当前所有会话。失败时抛错（调用方按“本轮不动”处理）。 */
  private async fetchSessions(): Promise<SessionInfo[]> {
    return withRequestTimeout(async signal => {
      const res = await fetch(`${this.base}api/sessions`, {
        credentials: 'same-origin',
        cache: 'no-store',
        signal,
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const json = await res.json();
      if (!json?.ok) throw new Error(String(json?.error ?? '读取会话失败'));
      if (!Array.isArray(json.data)) throw new Error('无效的会话列表');
      return json.data as SessionInfo[];
    }, SESSION_REQUEST_TIMEOUT_MS);
  }

  /**
   * 新建标签页前检查会话数是否已达上限，避免服务端拒绝后前端一直重连。
   *
   * 存活的断线会话也占名额，不能为了新建终端而结束旧任务；已退出且无人
   * 连接的会话可由后端清理。并发创建、过期孤儿回收仍以服务端判定为准。
   */
  private async atSessionLimit(): Promise<boolean> {
    if (!this.maxSessions) return false;
    try {
      const list = await this.fetchSessions();
      if (list.length < this.maxSessions) return false;
      const occupied = list.filter((s) => s?.alive !== false || Number(s?.clients ?? 0) > 0).length;
      return occupied >= this.maxSessions;
    } catch {
      return false;
    }
  }

  /** 会话标签的显示名：当前目录名 + 会话 id 短号，方便区分不同窗口。 */
  private sessionTitle(s: SessionInfo): string {
    const trimmed = (s.cwd || '').replace(/\/+$/, '');
    const base = trimmed && trimmed !== '/' ? trimmed.split('/').pop() : 'root';
    const short = s.id.length > 18 ? `${s.id.slice(0, 15)}…` : s.id;
    return `${base || '会话'} · ${short}`;
  }

  private readBlankFlag(): boolean {
    try {
      return localStorage.getItem(BLANK_KEY) === '1';
    } catch {
      return false;
    }
  }

  private setBlankFlag(blank: boolean): void {
    try {
      if (blank) localStorage.setItem(BLANK_KEY, '1');
      else localStorage.removeItem(BLANK_KEY);
    } catch {
      /* 隐私模式下忽略 */
    }
  }

  // Never offer to create a replacement session because its first snapshot timed out.
  private setInitialStatus(state: 'loading' | 'failed' | 'empty'): void {
    const button=document.getElementById('empty-new') as HTMLButtonElement;
    const title=document.getElementById('empty-title')!, sub=document.getElementById('empty-description')!;
    const copy = {loading:['正在连接终端','正在读取已有会话，不会重复启动命令。','正在连接'],
      failed:['暂时无法读取会话','请检查应用是否正在运行。恢复连接后会重新打开原会话。','重新连接'],
      empty:['没有打开的会话','新建会话后，就可以在这里输入命令。','新建会话']}[state];
    if (title.textContent !== copy[0]) title.textContent = copy[0];
    sub.textContent = copy[1]; button.textContent=copy[2]; button.disabled=state==='loading';
    this.showEmpty(true);
  }

  /** 没有标签页时显示空白页，而不是偷偷新建一个 shell。 */
  private showEmpty(show: boolean): void {
    const empty = document.getElementById('empty-state');
    if (empty) empty.hidden = !show;
    this.searchToggle.disabled = show;
    if (show) {
      this.closeSearch();
      this.updateConnIndicator('offline');
      this.updateStatusBar();
    }
  }

  /**
   * 定时同步服务端会话列表。
   *
   * 这是“所有窗口都能被看到”的核心：
   *   - 服务端多出来的会话（别的设备、别的用户、刷新后遗留的）→ 自动加标签；
   *   - 服务端没有的会话 → 自动移除标签，避免显示已死会话；
   *   - 关闭标签页时放进 closingSids，防止 DELETE 尚未完成时又被加回来。
   */
  private startSessionSync(): void {
    if (this.syncTimer !== null) return;
    this.syncTimer = window.setInterval(() => {
      // 页面在后台（切到其它标签、手机锁屏）时不做轮询：
      // 这时用户看不到标签栏，每 2.5 秒一次的 HTTP 请求纯属浪费，
      // NAS 上还活着几十个终端，前台页面越多越明显。
      // 回到前台时由 visibilitychange 立刻补一次，不会漏掉新会话。
      if (document.hidden) return;
      void this.syncSessions();
    }, SESSION_SYNC_MS);
  }

  private async syncSessions(): Promise<void> {
    if (this.syncing) return;
    this.syncing = true;
    const snapshot = new Map(this.tabs.map(t => [t, t.session.sid]));
    try {
      const list = await this.fetchSessions();
      const live = new Map<string, SessionInfo>();
      for (const s of list) {
        if (s?.alive === false || !s?.id || this.closingSids.has(s.id)) continue;
        live.set(s.id, s);
      }
      this.sessionMeta = live;
      if (this.startupTabs !== null) {
        const restored = this.startupTabs;
        this.startupTabs = null;
        if (!this.tabs.length) this.setInitialStatus('empty');
        this.restoreSessions(live, restored);
        return;
      }

      // 保留已收到退出帧的终端，用户可以查看末尾输出、关闭或手动重启。
      // 轮询可能比 WebSocket 的最后输出/退出帧先到；连接仍在线时不抢先拆视图。
      // 遍历请求开始时的标签对象，而不是跨 await 保存可能发生变化的下标。
      for (const [tab, sid] of snapshot) {
        if (!sid || tab.session.sid !== sid || live.has(sid) || this.closingSids.has(sid)
          || tab.session.isExited || tab.session.connState === 'online') continue;
        const index = this.tabs.indexOf(tab);
        if (index >= 0) await this.removeTab(index, false);
      }

      // 别的设备新开的会话：自动出现标签页。
      // 新建会话有 1~2 秒的“服务端已建、前端还没收到 S_READY”窗口，
      // 这段时间先不加，避免同一个会话出现两个标签页。
      const before = this.tabs.length;
      for (const s of live.values()) {
        if (s.created < 2 || this.closingSids.has(s.id)) continue;
        if (this.tabs.some((t) => t.session.sid === s.id)) continue;
        this.createTab(null, s.id, this.sessionTitle(s));
      }
      if (before === 0 && this.tabs.length > 0) this.activate(0, document.activeElement === document.body);

      this.updateStatusBar();
    } catch {
      // 首次请求失败保留恢复计划；前台/定时同步共用同一把锁，避免重复创建 Shell。
      if (this.startupTabs !== null && !this.tabs.length) this.setInitialStatus('failed');
    } finally {
      this.syncing = false;
    }
  }

  private createTab(
    cmd: string | null,
    sid: string | null = null,
    title?: string,
  ): Tab {
    // 同一个服务端会话只能有一个标签页。
    // 其他设备/浏览器可能同时在创建或续接，绝不为已知的 sid 增加第二份视图。
    if (sid) {
      const existing = this.tabs.find((t) => t.session.sid === sid);
      if (existing) return existing;
    }
    const id = ++this.seq;
    const el = document.createElement('div');
    el.className = 'tab';
    el.setAttribute('role', 'tab');
    el.setAttribute('aria-selected', 'false');
    el.tabIndex = -1;
    el.addEventListener('keydown', (event) => {
      if (event.target !== el) return;
      const index = this.tabs.findIndex(t => t.id === id);
      const count = this.tabs.length;
      let next: number;
      switch (event.key) {
        case 'ArrowLeft': next = (index + count - 1) % count; break;
        case 'ArrowRight': next = (index + 1) % count; break;
        case 'Home': next = 0; break;
        case 'End': next = count - 1; break;
        case 'Enter': this.activate(index); return;
        default: return;
      }
      event.preventDefault();
      this.activate(next);
      this.tabs[next].el.focus();
    });
    const defaultLabel = cmd || `终端 ${id}`;
    const label = title ?? defaultLabel;
    el.title = label;

    const iconEl = document.createElement('span');
    iconEl.className = 'tab-icon';
    iconEl.setAttribute('aria-hidden', 'true');
    iconEl.innerHTML =
      '<svg viewBox="0 0 16 16" width="13" height="13"><path d="M3.2 4.4 6.4 8l-3.2 3.6M8 11.8h4.8" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"/></svg>';

    const titleEl = document.createElement('span');
    titleEl.className = 'title';
    titleEl.textContent = label;

    const dotEl = document.createElement('span');
    dotEl.className = 'dot';
    dotEl.title = '会话已结束，点击重新启动';

    const closeBtn = document.createElement('button');
    closeBtn.className = 'close';
    closeBtn.textContent = '×';
    closeBtn.title = '关闭标签页并结束会话';
    closeBtn.setAttribute('aria-label', '关闭标签页并结束会话');
    closeBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      this.closeTab(this.tabs.findIndex((t) => t.id === id));
    });

    el.append(iconEl, titleEl, dotEl, closeBtn);
    el.addEventListener('mousedown', (e) => {
      if (e.button === 1) {
        e.preventDefault();
        this.closeTab(this.tabs.findIndex((t) => t.id === id));
      }
    });
    el.addEventListener('click', () => this.activate(this.tabs.findIndex((t) => t.id === id)));
    el.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      e.stopPropagation();
      this.showTabMenu(e, this.tabs.findIndex((t) => t.id === id));
    });
    dotEl.addEventListener('click', (e) => {
      e.stopPropagation();
      this.restartTab(this.tabs.findIndex((t) => t.id === id));
    });

    const panel = document.createElement('div');
    panel.className = 'pane';
    const selectPane = () => {
      const index = this.tabs.findIndex(t => t.id === id);
      if (this.splitIds?.includes(id) && index >= 0 && index !== this.activeIndex) this.activate(index, false);
    };
    // Keep keyboard, clipboard and status targets bound to the pane that actually drew focus.
    panel.addEventListener('pointerdown', selectPane, true);
    panel.addEventListener('focusin', selectPane);
    this.panes.appendChild(panel);

    const session = new TerminalSession({
      base: this.base,
      sid,
      cmd,
      fontSize: this.fontSize,
      onReady: (info) => {
        if (!title && titleEl.textContent === defaultLabel) {
          this.setTitle(id, defaultLabel);
        }
        const cur = this.tabs.find((t) => t.id === id);
        if (cur) {
          cur.pid = info.pid ?? null;
          cur.dotEl.classList.remove('on');
          // A new tab has no sid at activation. Commit the URL when *this* tab's
          // handshake completes; a late ready for a background tab must not steal it.
          if (cur === this.tabs[this.activeIndex]) this.updateHash(cur);
        }
        // 如果 WS 就绪帧晚到，轮询可能已把同一 sid 发现为一个标签页。保留用户
        // 最初打开的页，只释放重复页的本地视图，不向服务端 DELETE 这份 PTY。
        for (let i = this.tabs.length - 1; i >= 0; i -= 1) {
          const other = this.tabs[i];
          if (other.id > id && other.session.sid === info.sid) void this.removeTab(i, false);
        }
        this.updateStatusBar();
        this.persist();
      },
      onTitle: (t) => this.setTitle(id, t),
      onSearch: (index, count) => {
        if (this.searchEl.hidden || this.tabs[this.activeIndex]?.id !== id) return;
        this.searchResult.textContent = count >= 128 ? '128+ 匹配' : count ? (index >= 0 ? (index + 1) + '/' : '') + count : '';
      },
      onExit: (info) => {
        this.dotElOf(id)?.classList.add('on');
        const idx = this.tabs.findIndex((t) => t.id === id);
        if (idx >= 0) {
          this.writeSystem(idx, `\r\n\x1b[90m[会话已结束，退出码 ${info.code}]\x1b[0m\r\n`);
        }
      },
      onState: (state) => this.onStateChange(id, state),
      onSize: () => {
        if (this.tabs[this.activeIndex]?.id === id) this.updateStatusBar();
      },
      // 终端就是纯终端：输入一律交给 shell，不做「说中文转给 AI」的拦截。
      // 要用 AI 请在右下角助手面板的输入框里说。
      onPasteRequest: () => {
        // 返回 false 表示「这次按键不该被吃掉」——让浏览器的原生粘贴照常发生。
        // 剪贴板 API 只在安全上下文（HTTPS / localhost）下存在，
        // HTTP 访问时返回 false，浏览器自己的粘贴就能用了。
        if (!navigator.clipboard?.readText) {
          this.clipboardNotice('请用 Ctrl+V、浏览器原生菜单或顶部「终端剪贴板」粘贴');
          return false;
        }
        void this.pasteFromClipboard();
        return true;
      },
      onCopyRequest: (openIfEmpty) => this.copySelection(openIfEmpty),
      onError: (message, code) => {
        this.dotElOf(id)?.classList.add('on');
        const idx = this.tabs.findIndex((t) => t.id === id);
        if (idx >= 0) {
          this.writeSystem(
            idx,
            `\r\n\x1b[31m${message}\x1b[0m\r\n` +
              (code === 'session_limit'
                ? '\x1b[90m可关闭不用的标签页后重试，或点击标签页上的圆点重启。\x1b[0m\r\n'
                : ''),
          );
        }
      },
    });

    const tab: Tab = {
      id,
      session,
      el,
      panel,
      titleEl,
      dotEl,
      title: titleEl.textContent ?? '终端',
      alias: '', group: '',
      cmd,
      pid: null,
    };
    this.tabs.push(tab);
    this.tabstrip.appendChild(el);
    this.showEmpty(false);
    this.setBlankFlag(false);
    // 新会话先挂载并测出真实行列数再握手，避免第一次提示符按默认尺寸换行。
    // 恢复的后台标签也要附着，防止会话满额时服务端按「无客户端」回收。
    if (sid) session.connect();
    this.persist();
    return tab;
  }

  private activate(index: number, focusTerminal = true): void {
    if (index < 0 || index >= this.tabs.length) return;
    // 搜索只针对当前标签页：切走后把搜索栏和高亮一起清掉，
    // 避免在 A 标签页查的词留在 B 标签页的界面上。
    this.closeSearch(false);
    if (this.splitIds && !this.splitIds.includes(this.tabs[index].id)) this.splitIds = null;
    this.panes.classList.toggle('split', !!this.splitIds);
    this.activeIndex = index;
    this.tabs.forEach((t, i) => {
      const on = i === index;
      t.el.classList.toggle('active', on);
      t.el.tabIndex = on ? 0 : -1;
      t.el.setAttribute('aria-selected', String(on));
      t.panel.classList.toggle('active', on);
      const slot = this.splitIds?.indexOf(t.id) ?? -1;
      if (slot < 0) delete t.panel.dataset.slot;
      else t.panel.dataset.slot = String(slot);
    });
    if (this.splitIds) {
      const second = this.tabs.find(t => this.splitIds!.includes(t.id) && t.id !== this.tabs[index].id);
      if (second) second.session.mount(second.panel);
    }
    const active = this.tabs[index];
    if (active) {
      active.el.scrollIntoView({ block: 'nearest', inline: 'nearest' });
      active.session.mount(active.panel);
      if (!active.session.sid && !active.session.isExited) active.session.connect();
      if (focusTerminal) active.session.focus();
      this.updateHash(active);
      this.updateConnIndicator(active.session.connState);
      this.updateStatusBar();
    }
  }

  private async closeTab(index: number): Promise<void> {
    await this.removeTab(index, true);
  }

  /**
   * 移除标签页。
   *
   * deleteSession = true：普通关闭/同步清理时调用，DELETE 服务端会话，
   * PTY 子进程会被 socket 关闭 + SIGKILL 链带下去，内存立即释放。
   * deleteSession = false：只清理本地视图（已结束的会话或客户端重复标签），
   * 不发送 DELETE。
   */
  private async removeTab(index: number, deleteSession: boolean): Promise<void> {
    if (index < 0 || index >= this.tabs.length) return;
    const tab = this.tabs[index];
    const wasActive = index === this.activeIndex;
    const sid = tab.session.sid;
    if (sid && deleteSession) this.closingSids.add(sid);
    const wasSplit = this.splitIds?.includes(tab.id) ?? false;
    if (wasSplit) { this.splitIds = null; this.panes.classList.remove('split'); }
    this.tabs.splice(index, 1);
    tab.el.remove();
    tab.panel.remove();
    if (this.tabs.length === 0) {
      this.activeIndex = -1;
      this.updateHash(null);
      this.showEmpty(true);
      this.setBlankFlag(true);
    } else if (wasActive) {
      this.activate(Math.min(index, this.tabs.length - 1));
    } else {
      if (index < this.activeIndex) this.activeIndex -= 1;
      if (wasSplit) this.activate(this.activeIndex, false);
      else this.updateStatusBar();
    }
    this.persist();
    try {
      await tab.session.close(deleteSession);
    } finally {
      if (sid && deleteSession) {
        // 给 DELETE 请求留一点完成时间，避免 2.5s 后的轮询把会话又加回来。
        window.setTimeout(() => this.closingSids.delete(sid), 5000);
      }
    }

  }

  private restartTab(index: number): void {
    const tab = this.tabs[index];
    if (!tab) return;
    // 重启会先删旧会话、再建新会话。旧 sid 在 DELETE 完成前也可能被轮询看到，
    // 先放进 closingSids，避免标签栏闪出一个重复标签。
    const oldSid = tab.session.sid;
    if (oldSid) {
      this.closingSids.add(oldSid);

    }
    tab.dotEl.classList.remove('on');
    tab.pid = null;
    this.updateStatusBar();
    void tab.session.restart().finally(() => {
      if (oldSid) window.setTimeout(() => this.closingSids.delete(oldSid), 5000);
    });
    this.activate(index);
  }

  private setTitle(id: number, title: string): void {
    const tab = this.tabs.find((t) => t.id === id);
    if (!tab) return;
    tab.title = title;
    tab.titleEl.textContent = tab.alias || title;
    tab.el.title = [tab.group, tab.alias || title].filter(Boolean).join(' / ');
    this.persist();
  }

  private dotElOf(id: number): HTMLElement | undefined {
    return this.tabs.find((t) => t.id === id)?.dotEl;
  }

  /** 向指定下标的标签页终端写一行系统提示（不经过 PTY）。 */
  private writeSystem(index: number, text: string): void {
    const tab = this.tabs[index];
    tab?.session.writeSystemLine(text);
  }

  private onStateChange(id: number, state: ConnState): void {
    const tab = this.tabs.find((t) => t.id === id);
    if (!tab) return;
    if (tab.id === this.tabs[this.activeIndex]?.id) this.updateConnIndicator(state);
  }

  private updateConnIndicator(state: ConnState): void {
    const session = this.tabs[this.activeIndex]?.session;
    this.touchKeys.setTarget(state === 'online' && session && !session.isExited ? session : null, !!session);
    this.connEl.classList.remove('online', 'connecting', 'offline');
    let text = '未连接';
    if (state === 'online') {
      this.connEl.classList.add('online');
      text = '已连接';
    } else if (state === 'connecting') {
      this.connEl.classList.add('connecting');
      text = '连接中';
    } else {
      this.connEl.classList.add('offline');
    }
    const label = this.connEl.querySelector('.conn-text');
    if (label) label.textContent = text;
  }

  /** 刷新底部状态栏：shell / cwd / 会话 id / 尺寸 / 字号。 */
  private updateStatusBar(): void {
    if (this.statEls.shell) this.statEls.shell.textContent = this.shell || '—';
    const tab = this.tabs[this.activeIndex];
    const meta = tab?.session.sid ? this.sessionMeta.get(tab.session.sid) : undefined;
    if (this.statEls.cwd) this.statEls.cwd.textContent = tab ? meta?.cwd || this.cwd || '—' : '—';
    if (this.statEls.font) this.statEls.font.textContent = `${this.fontSize}px`;

    const size = tab?.session.size;
    if (this.statEls.size) {
      this.statEls.size.textContent =
        size && size.cols > 0 && size.rows > 0 ? `${size.cols}×${size.rows}` : '—';
    }
    if (this.statEls.session) {
      const sid = tab?.session.sid ?? '';
      if (!tab) {
        this.statEls.session.textContent = '';
      } else if (!sid) {
        this.statEls.session.textContent = '未建立会话';
      } else {
        const short = sid.length > 14 ? `${sid.slice(0, 14)}…` : sid;
        const pid = tab.pid ? ` · pid ${tab.pid}` : '';
        const clients = meta && meta.clients > 1 ? ` · ${meta.clients} 个客户端` : '';
        this.statEls.session.textContent = `${short}${pid}${clients}`;
      }
    }
  }

  // ------------------------------------------------------------------ 主题

  private readSavedTheme(): 'dark' | 'light' {
    try {
      const v = localStorage.getItem(THEME_KEY);
      if (v === 'light' || v === 'dark') return v;
    } catch {
      /* 隐私模式下 localStorage 不可用 */
    }
    return document.documentElement.dataset.theme === 'light' ? 'light' : 'dark';
  }

  private readSavedFontSize(fallback: number): number {
    try {
      const v = Number(localStorage.getItem(FONT_KEY));
      if (Number.isFinite(v) && v >= FONT_MIN && v <= FONT_MAX) return v;
    } catch {
      /* 忽略 */
    }
    return fallback;
  }

  private applyTheme(theme: 'dark' | 'light', save = true): void {
    document.documentElement.dataset.theme = theme;
    for (const t of this.tabs) t.session.setTheme(theme);
    if (save) {
      try {
        localStorage.setItem(THEME_KEY, theme);
      } catch {
        /* 忽略 */
      }
    }
  }

  private openHelp(): void {
    this.hideMenu();
    const dlg = document.getElementById('help-dialog') as HTMLDialogElement | null;
    if (!dlg) return;
    if (typeof dlg.showModal === 'function') {
      if (!dlg.open) dlg.showModal();
    } else {
      dlg.setAttribute('open', '');
    }
  }

  // ------------------------------------------------------------------ 快捷键

  private bindGlobalEvents(): void {
    const newBtn = document.getElementById('newtab') as HTMLButtonElement;
    newBtn.addEventListener('click', () => {
      void this.newTab(this.defaultCommand());
    });

    const permissionTrigger=document.getElementById('session-permissions')!;
    const details=document.getElementById('session-details')!;
    permissionTrigger.addEventListener('click',()=>{
      if (details.matches(':popover-open')) details.hidePopover();
      showAccess(this.base,document.querySelector<HTMLButtonElement>('.session-toggle')!);
    });
    const emptyNew = document.getElementById('empty-new');
    emptyNew?.addEventListener('click', (e) => {
      e.stopPropagation();
      if (this.startupTabs !== null) { void this.syncSessions(); void this.loadServerConfig(); return; }
      void this.newTab(this.defaultCommand());
    });

    const menuBtn = document.getElementById('newtab-menu') as HTMLButtonElement;
    menuBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      this.showMenu(menuBtn);
    });

    const themeBtn = document.getElementById('theme-toggle');
    themeBtn?.addEventListener('click', (e) => {
      e.stopPropagation();
      const current = document.documentElement.dataset.theme === 'light' ? 'light' : 'dark';
      this.applyTheme(current === 'light' ? 'dark' : 'light');
    });

    const helpBtn = document.getElementById('help');
    helpBtn?.addEventListener('click', (e) => {
      e.stopPropagation();
      this.openHelp();
    });
    const statusHelp = document.getElementById('status-help');
    statusHelp?.addEventListener('click', (e) => {
      e.stopPropagation();
      this.openHelp();
    });

    // ---- 终端搜索（Ctrl+Shift+F）----
    this.searchToggle.addEventListener('click', () => {
      if (this.searchEl.hidden) this.openSearch();
      else this.closeSearch();
    });
    const fullscreen = document.getElementById('fullscreen') as HTMLButtonElement;
    if (document.fullscreenEnabled) {
      fullscreen.hidden = false;
      document.addEventListener('fullscreenchange', () => {
        fullscreen.title = document.fullscreenElement ? '退出全屏' : '进入全屏';
        fullscreen.setAttribute('aria-label', fullscreen.title);
        this.focusActive();
      });
      fullscreen.addEventListener('click', async () => {
        try {
          if (document.fullscreenElement) await document.exitFullscreen();
          else await document.documentElement.requestFullscreen();
        } catch {
          fullscreen.title = '浏览器阻止了全屏切换';
        }
      });
    }
    this.searchInput.addEventListener('input', () => {
      window.clearTimeout(this.searchTimer);
      this.searchTimer = window.setTimeout(() => this.runSearch(false, true), 100);
    });
    for (const id of ['search-case', 'search-word']) {
      const button = document.getElementById(id)!;
      button.addEventListener('click', () => {
        button.setAttribute('aria-pressed', String(button.getAttribute('aria-pressed') !== 'true'));
        // xterm caches by text; explicitly invalidate when only the matching options change.
        this.activeSession()?.searchClear();
        this.runSearch(false, true);
      });
    }
    this.searchInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        this.runSearch(e.shiftKey);
      } else if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        this.closeSearch();
      }
    });
    document.getElementById('search-prev')?.addEventListener('click', (e) => {
      e.stopPropagation();
      this.runSearch(true);
    });
    document.getElementById('search-next')?.addEventListener('click', (e) => {
      e.stopPropagation();
      this.runSearch(false);
    });
    document.getElementById('search-close')?.addEventListener('click', (e) => {
      e.stopPropagation();
      this.closeSearch();
    });
    const helpDialog = document.getElementById('help-dialog') as HTMLDialogElement | null;
    document.getElementById('help-close')?.addEventListener('click', () => {
      if (helpDialog && typeof helpDialog.close === 'function') helpDialog.close();
      else helpDialog?.removeAttribute('open');
    });
    helpDialog?.addEventListener('click', (e) => {
      if (e.target === helpDialog && typeof helpDialog.close === 'function') helpDialog.close();
    });

    document.addEventListener('click', () => this.hideMenu());

    document.addEventListener(
      'keydown',
      (e) => {
        // xterm 的捕获监听器不会检查 defaultPrevented；应用快捷键必须停在
        // document，不能一边切页/打开搜索，一边给原 PTY 发送控制字符。
        const claim = () => { e.preventDefault(); e.stopPropagation(); };
        if (e.getModifierState('AltGraph') || e.isComposing || e.keyCode === 229) return;
        // Ctrl+Alt+K：AI 面板开关；Ctrl+Alt+A：AI 设置（普通版没有这两项）
        if (this.ai.enabled && e.ctrlKey && e.altKey) {
          if (e.key === 'k' || e.key === 'K') {
            claim();
            if (!e.repeat) this.ai.toggle();
            return;
          }
          if (e.key === 'a' || e.key === 'A') {
            claim();
            if (!e.repeat) this.ai.openSettings();
            return;
          }
        }

        // 焦点在输入框 / 弹窗里时，除了上面两个，不要再抢按键：
        // 在聊天框里按 Ctrl+Shift+W 应该只是输入，不能把标签页关掉。
        const target = e.target as HTMLElement | null;
        // 注意：xterm 用一个隐藏 <textarea> 接收键盘输入，它的 target 也是 TEXTAREA。
        // 不能把它当成普通输入框，否则在终端里按 Ctrl+Shift+T/W/C/V 会被这里直接跳过。
        const inTerminal = !!target?.closest('.xterm');
        const inInput =
          !inTerminal &&
          !!target &&
          (target.tagName === 'INPUT' ||
            target.tagName === 'TEXTAREA' ||
            target.isContentEditable ||
            !!target.closest('dialog'));
        if (inInput) return;

        // User bindings only claim with an exact modifier match; copy/paste remain owned by xterm.
        const action = this.workspace.action(e);
        if (action) {
          claim();
          if (!e.repeat) {
            if (action === 'new') void this.newTab(this.defaultCommand());
            if (action === 'close') void this.closeTab(this.activeIndex);
            if (action === 'find') this.openSearch();
          }
          return;
        }

        // Ctrl+Tab / Ctrl+Shift+Tab：切换标签页
        if (e.ctrlKey && !e.altKey && e.key === 'Tab') {
          claim();
          const dir = e.shiftKey ? -1 : 1;
          this.activate((this.activeIndex + dir + this.tabs.length) % this.tabs.length);
          return;
        }

        // Alt+Shift 组合：旧版快捷键保留，避免打断已有习惯
        if (e.altKey && e.shiftKey) {
          const key = e.key.toLowerCase();
          if (key === 't') {
            claim();
            if (!e.repeat) void this.newTab(this.defaultCommand());
            return;
          }
          if (key === 'w') {
            claim();
            if (!e.repeat) void this.closeTab(this.activeIndex);
            return;
          }
          if (e.key === 'ArrowRight' || e.key === 'ArrowDown') {
            claim();
            this.activate((this.activeIndex + 1) % this.tabs.length);
            return;
          }
          if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') {
            claim();
            this.activate((this.activeIndex - 1 + this.tabs.length) % this.tabs.length);
            return;
          }
          if (/^[1-9]$/.test(e.key)) {
            claim();
            const idx = Number(e.key) - 1;
            if (idx < this.tabs.length) this.activate(idx);
            return;
          }
        }

        // 字号调整
        if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey) {
          if (e.key === '=' || e.key === '+') {
            claim();
            this.setFontSize(this.fontSize + 1);
          } else if (e.key === '-') {
            claim();
            this.setFontSize(this.fontSize - 1);
          } else if (e.key === '0') {
            claim();
            this.setFontSize(this.initialFontSize);
          }
        }
      },
      true,
    );

    // 飞牛桌面切换深浅色。
    // 只接受同源消息，或来自父窗口/ opener 的消息（fnOS 桌面就是父窗口），
    // 避免被任意第三方页面 postMessage 改掉配色。
    window.addEventListener('message', (event) => {
      const trusted =
        event.origin === location.origin ||
        event.source === window.parent ||
        event.source === window.opener;
      if (!trusted) return;
      const data = event?.data;
      if (!data || typeof data !== 'object') return;
      if (data.type === 'theme' || data.type === 'themeChange') {
        const theme = data.theme ?? data.value;
        if (theme === 'light' || theme === 'dark') {
          this.applyTheme(theme, false);
        }
      }
    });

    // 拖拽面板 / 窗口尺寸变化后让 xterm 重新 fit
    window.addEventListener('resize', () => {
      this.tabs[this.activeIndex]?.session.refreshSize();
    });

    // Browsers can suspend timers in the background or discard the page before
    // a delayed save fires. Flush only dirty state; never erase a pending restore.
    window.addEventListener('pagehide', () => this.flushPersist());
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) {
        this.flushPersist();
        return;
      }
      // 回到前台：先补一次会话同步（后台期间可能别的设备新建/关闭了会话），
      // 隐藏的标签没有可测量的尺寸，切换到它时再恢复渲染。
      void this.syncSessions();
      this.tabs[this.activeIndex]?.session.onVisible();
    });
  }

  private setFontSize(size: number): void {
    this.fontSize = Math.max(FONT_MIN, Math.min(FONT_MAX, size));
    for (const t of this.tabs) t.session.setFontSize(this.fontSize);
    this.updateStatusBar();
    try {
      localStorage.setItem(FONT_KEY, String(this.fontSize));
    } catch {
      /* 忽略 */
    }
  }

  private copySelection(openIfEmpty = false): boolean {
    const session = this.activeSession();
    if (!session) return false;
    const text = session.getSelection();
    if (!text) {
      if (openIfEmpty) this.clipboard.open('未选择文字。可在这里选取当前屏幕内容。');
      return openIfEmpty;
    }
    void copyText(text).then(ok => {
      if (session === this.activeSession()) {
        this.clipboardNotice(ok ? '已复制终端选区' : '未能写入剪贴板，请点顶部「终端剪贴板」手动复制');
      }
    });
    return true;
  }

  /** 菜单项：左侧文案，右侧灰色提示（快捷键等）。 */
  private addMenuItem(
    label: string,
    hint: string,
    action: () => void,
    danger = false,
  ): void {
    const btn = document.createElement('button');
    btn.textContent = label;
    if (danger) btn.classList.add('danger');
    if (hint) {
      const small = document.createElement('small');
      small.textContent = hint;
      btn.appendChild(small);
    }
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      this.hideMenu();
      action();
    });
    this.menuEl.appendChild(btn);
  }

  private addMenuSeparator(): void {
    this.menuEl.appendChild(document.createElement('hr'));
  }

  /** 把菜单摆到视口内的合适位置（右下角会自动往回收，避免出界）。 */
  private placeMenu(x: number, y: number): void {
    const viewport = window.visualViewport;
    const width = viewport?.width ?? window.innerWidth, height = viewport?.height ?? window.innerHeight;
    const x0 = viewport?.offsetLeft ?? 0, y0 = viewport?.offsetTop ?? 0;
    this.menuEl.style.maxWidth = `${Math.max(80, width - 16)}px`;
    this.menuEl.style.maxHeight = `${Math.max(60, height - 16)}px`;
    this.menuEl.hidden = false;
    const rect = this.menuEl.getBoundingClientRect();
    const left = Math.min(x, x0 + width - rect.width - 8);
    const top = Math.min(y, y0 + height - rect.height - 8);
    this.menuEl.style.left = `${Math.max(x0 + 8, left)}px`;
    this.menuEl.style.top = `${Math.max(y0 + 8, top)}px`;
  }

  private showMenu(anchor: HTMLElement): void {
    this.menuEl.replaceChildren();
    this.addMenuItem('默认命令', this.startupCommand || '普通 Shell', () => {
      void this.newTab(this.defaultCommand());
    });
    this.addMenuItem('空白 Shell', '', () => {
      void this.newTab(''); // 显式空白，不执行管理员的默认启动命令。
    });
    // User-selected preset only: never rewrite what they typed or change an
    // existing PTY. A missing CLI simply returns to the new shell's prompt.
    this.addMenuItem('Codex（可滚动历史）', '需已安装 CLI', () => {
      void this.newTab('codex --no-alt-screen');
    });
    this.addMenuSeparator();
    if (this.ai.enabled) {
      this.addMenuItem('AI 助手', this.ai.isVisible() ? '已打开' : 'Ctrl+Alt+K', () => this.ai.toggle());
      this.addMenuItem('AI 设置', 'Ctrl+Alt+A', () => this.ai.openSettings());
    }
    this.addMenuSeparator();
    if (this.access.workspace) this.addMenuItem('连接持久工作区', 'tmux', () => openPersistentWorkspace(cmd => this.newTab(cmd), this.base));
    if (STORE_BUILD || this.access.profile !== 'unknown') this.addMenuItem('访问与权限', this.access.restricted ? '应用专用账户' : '', () => showAccess(this.base,anchor));
    this.addMenuItem('诊断与设置备份', '', () => openSupportTools());
    this.addMenuItem('终端工作台', '分组 / 分屏 / 收藏', () => this.workspace.open());
    this.addMenuItem('快捷键与帮助', '?', () => this.openHelp());
    const rect = anchor.getBoundingClientRect();
    this.placeMenu(rect.left, rect.bottom + 6);
  }

  /** 标签页右键菜单：重启、复制会话 ID、关闭。 */
  private showTabMenu(e: MouseEvent, index: number): void {
    const tab = this.tabs[index];
    if (!tab) return;
    // Polling and middle-clicks can remove tabs while this menu stays open.
    // Resolve the original tab *and PTY* at click time, never its old array slot.
    const sid = tab.session.sid;
    const onTarget = (action: (current: number) => void) => () => {
      const current = this.tabs.indexOf(tab);
      if (current >= 0 && tab.session.sid === sid) action(current);
    };
    this.menuEl.replaceChildren();
    this.addMenuItem('重启会话', '重新申请 PTY', onTarget(current => this.restartTab(current)));
    this.addMenuItem('复制会话 ID', sid ? '' : '尚未建立', onTarget(() => {
      if (sid) void copyText(sid);
    }));
    this.addMenuSeparator();
    this.addMenuItem('关闭标签页（结束会话）', this.workspace.shortcut('close'), onTarget(current => void this.closeTab(current)), true);
    this.placeMenu(e.clientX, e.clientY);
  }

  private async pasteFromClipboard(): Promise<boolean> {
    this.pasteCallCount += 1;
    // Clipboard permission prompts may outlive the originating tab or PTY.
    const session = this.activeSession();
    const sid = session?.sid;
    const input = session?.textarea;
    if (!session || !sid || session.connState !== 'online' || session.isExited) return false;
    try {
      const text = await navigator.clipboard.readText();
      if (this.activeSession() !== session || session.sid !== sid || session.textarea !== input ||
          session.isExited || session.connState !== 'online' || document.querySelector('dialog[open]')) return false;
      if (text) session.paste(text);
      return true;
    } catch {
      this.clipboardNotice('无法读取剪贴板，请用 Ctrl+V，或点顶部「终端剪贴板」手动粘贴');
      return false;
    }
  }

  private clipboardNotice(message: string): void {
    const hint = document.getElementById('clipboard-hint');
    if (!hint) return;
    hint.textContent = message;
    hint.hidden = false;
    if (this.noticeTimer !== null) window.clearTimeout(this.noticeTimer);
    this.noticeTimer = window.setTimeout(() => {
      hint.hidden = true;
      this.noticeTimer = null;
    }, 8000);
  }

  private hideMenu(): void {
    this.menuEl.hidden = true;
  }

  // ------------------------------------------------------------------ 搜索

  /** 打开终端搜索栏（Ctrl+Shift+F）。没有活动标签页时什么也不做。 */
  openSearch(): void {
    if (!this.tabs[this.activeIndex]) return;
    this.searchEl.hidden = false;
    this.searchToggle.setAttribute('aria-expanded', 'true');
    this.searchInput.focus();
    this.searchInput.select();
    if (this.searchInput.value) this.runSearch(false, true);
  }

  /** 关闭搜索栏并清掉高亮。 */
  closeSearch(restoreFocus = true): void {
    window.clearTimeout(this.searchTimer);
    if (this.searchEl.hidden) return;
    this.searchEl.hidden = true;
    this.searchToggle.setAttribute('aria-expanded', 'false');
    this.searchResult.textContent = '';
    this.searchInput.value = '';
    this.tabs[this.activeIndex]?.session.searchClear();
    if (restoreFocus) this.tabs[this.activeIndex]?.session.focus();
  }

  /**
   * 在当前活动终端里查找文本。返回是否命中。
   *
   * 供快捷键、搜索栏和自动化验证共用：`backward` 往回找，
   * `incremental` 表示还在输入（不累积高亮装饰）。
   */
  searchActive(query: string, backward = false, incremental = false): boolean {
    const tab = this.tabs[this.activeIndex];
    if (!tab || !query) return false;
    return tab.session.searchFind(query.slice(0, 256), backward, incremental,
      document.getElementById('search-case')!.getAttribute('aria-pressed') === 'true',
      document.getElementById('search-word')!.getAttribute('aria-pressed') === 'true');
  }

  private runSearch(backward: boolean, incremental = false): void {
    window.clearTimeout(this.searchTimer);
    if (this.searchEl.hidden) return;
    const query = this.searchInput.value;
    const found = this.searchActive(query, backward, incremental);
    if (!query || !found) {
      this.tabs[this.activeIndex]?.session.searchClear();
      this.searchResult.textContent = query ? '无匹配' : '';
    }
  }

  // ------------------------------------------------------------------ 持久化

  private defaultCommand(): string | null {
    const cmd = this.startupCommand.trim();
    return cmd.length > 0 ? cmd : null;
  }

  private persist(): void {
    if (this.persistTimer !== null) window.clearTimeout(this.persistTimer);
    this.persistTimer = window.setTimeout(() => this.flushPersist(), 400);
  }

  private flushPersist(): void {
    if (this.persistTimer === null) return;
    window.clearTimeout(this.persistTimer);
    this.persistTimer = null;
    // 只持久化**已经拿到 sid** 的标签页。
    // 刚建好、还没收到 S_READY 的标签页 sid 是 null：如果这时候刷新页面，
    // 恢复时会新建一个会话，原来那个没人认领、也不会被回收，成了孤儿会话。
    const data: PersistedTab[] = this.tabs
      .filter((t) => !!t.session.sid)
      .map((t) => ({
        sid: t.session.sid,
        cmd: t.cmd,
        title: t.title,
        ...(t.group ? { group: t.group } : {}), ...(t.alias ? { alias: t.alias } : {}),
      }));
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(data));
    } catch {
      /* 隐私模式下可能不可用 */
    }
  }

  private restore(): PersistedTab[] {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) return [];
      const parsed: unknown = JSON.parse(raw);
      if (!Array.isArray(parsed)) return [];
      // 单条旧记录损坏不应阻塞所有在线终端的恢复，也不能把非字符串当启动命令。
      return parsed.filter((t): t is PersistedTab => !!t && typeof t.sid === 'string'
        && (t.cmd === null || typeof t.cmd === 'string') && typeof t.title === 'string');
    } catch {
      return [];
    }
  }

  /** 当前活动标签页终端的可见文本（供自动化验证使用）。 */
  activeBufferText(): string {
    const tab = this.tabs[this.activeIndex];
    return tab ? tab.session.bufferText() : '';
  }

  /** 当前活动终端会话（供自动化验证与快捷键测试使用）。 */
  activeSession(): TerminalSession | null {
    return this.tabs[this.activeIndex]?.session ?? null;
  }

  /** 聚焦当前活动终端。 */
  focusActive(): void {
    this.tabs[this.activeIndex]?.session.focus();
  }

  /** 新建一个标签页（带上限预检）。 */
  async newTab(cmd: string | null): Promise<void> {
    if (await this.atSessionLimit()) {
      const message = `已达会话上限（${this.maxSessions} 个）。请先关闭不用的标签页再新建。`;
      if (this.activeIndex >= 0) {
        this.writeSystem(this.activeIndex, `\r\n\x1b[33m${message}\x1b[0m\r\n`);
      } else {
        window.alert(message);
      }
      return;
    }
    this.setBlankFlag(false);
    this.showEmpty(false);
    this.createTab(cmd);
    this.activate(this.tabs.length - 1);
  }

  /** 标签页数量。 */
  get tabCount(): number {
    return this.tabs.length;
  }

  /** 当前活动标签页的服务端会话 id（供自动化验证使用）。 */
  get activeSid(): string {
    const tab = this.tabs[this.activeIndex];
    return tab?.session.sid ?? '';
  }

  /** AI 面板当前是否可见（供自动化验证使用）。 */
  get aiVisible(): boolean {
    return this.ai.isVisible();
  }

  /** 显示 / 收起 AI 面板（供自动化验证与快捷键复用）。 */
  toggleDock(): void {
    this.ai.toggle();
  }

  private updateHash(tab: Tab | null): void {
    const sid = tab?.session.sid;
    const next = sid ? `#${sid}` : '';
    if (location.hash !== next) {
      history.replaceState(history.state, '', next || location.pathname + location.search);
    }
  }

  private tabFromHash(): number {
    const sid = location.hash.replace(/^#/, '');
    if (!sid) return -1;
    return this.tabs.findIndex((t) => t.session.sid === sid);
  }
}
