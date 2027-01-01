import { apiFetch as fetch } from './browser-proof';
import { Terminal } from '@xterm/xterm';
import { TerminalWheel } from './wheel';
import { TerminalOutputQueue, WRITE_CHUNK_BYTES } from './output-queue';
import { FitAddon } from '@xterm/addon-fit';
import { SearchAddon } from '@xterm/addon-search';
import { WebLinksAddon } from '@xterm/addon-web-links';
import { Unicode11Addon } from '@xterm/addon-unicode11';
import '@xterm/xterm/css/xterm.css';
import { withRequestTimeout } from './requestTimeout';

/** 帧类型：与服务端 Rust 实现一一对应 */
const C_INPUT = 0x01;
const C_RESIZE = 0x02;
const C_TERM_RESPONSE = 0x05;
const S_OUTPUT = 0x01;
const S_EXIT = 0x02;
const S_READY = 0x03;
const S_ERROR = 0x04;
const S_HEARTBEAT = 0x05;

/**
 * xterm.js 对 OSC 4/10/11/12 与 DA 查询的自动应答。
 *
 * 这些应答是终端模拟器“替用户”生成的，不是键盘输入；必须在 onData
 * 里单独识别出来，走 C_TERM_RESPONSE 控制帧，而不是混进普通输入。
 * 后端会再核对发起查询的前台进程是否还在读，核对不通过就丢弃——
 * 这样程序查询后立即退出时，rgb:... / 1;2c 不会灌进 Shell 输入框。
 */
const TERMINAL_RESPONSE_RE =
  /^(?:\x1b\[(?:[?>]?[0-9;]*c|[0-9]+n|[?>]?[0-9]+;[0-9]+R|[?>]?[0-9]+;[0-9]+\$y|[0-9]+(?:;[0-9]+)+t)|\x1b\](?:4;\d+;rgb:[0-9a-fA-F]{1,4}\/[0-9a-fA-F]{1,4}\/[0-9a-fA-F]{1,4}|10;rgb:[0-9a-fA-F]{1,4}\/[0-9a-fA-F]{1,4}\/[0-9a-fA-F]{1,4}|11;rgb:[0-9a-fA-F]{1,4}\/[0-9a-fA-F]{1,4}\/[0-9a-fA-F]{1,4}|12;rgb:[0-9a-fA-F]{1,4}\/[0-9a-fA-F]{1,4}\/[0-9a-fA-F]{1,4})(?:\x07|\x1b\\))+$/;

function isTerminalResponse(data: string): boolean {
  return data.length > 2 && data.charCodeAt(0) === 0x1b && TERMINAL_RESPONSE_RE.test(data);
}

export type ConnState = 'connecting' | 'online' | 'offline';

export interface ReadyInfo {
  sid: string;
  shell: string;
  cwd: string;
  pid: number | null;
  cols: number;
  rows: number;
  version: string;
  appName: string;
  /** 会话处于备用屏幕（全屏 TUI） */
  altScreen?: boolean;
  /** 回放里没有备用屏幕入口，客户端需要自己先切进去 */
  needAltEnter?: boolean;
  /** 应用层心跳间隔；旧版服务端不提供。 */
  heartbeatMs?: number;
}

export interface TerminalSessionOpts {
  base: string;
  sid?: string | null;
  cmd?: string | null;
  fontSize?: number;
  onReady?: (info: ReadyInfo) => void;
  onExit?: (info: { code: number; signal: number | null }) => void;
  onTitle?: (title: string) => void;
  onSearch?: (index: number, count: number) => void;
  onState?: (state: ConnState) => void;
  /** 终端行列数变化（底部状态栏用） */
  onSize?: (cols: number, rows: number) => void;
  /** 服务端明确拒绝（会话数超限等）时回调：提示用户，且不再自动重连 */
  onError?: (message: string, code: string) => void;
  /** 右键粘贴（Windows Terminal 的默认行为）；返回 true 表示已处理 */
  onPasteRequest?: () => boolean;
  /** 有选区复制；Ctrl+Shift+C 无选区时允许打开手动复制面板。 */
  onCopyRequest?: (openIfEmpty?: boolean) => boolean;
}

const READY_TIMEOUT_MS = 20_000;
const DELETE_TIMEOUT_MS = 4_000;

/** 深色终端与工作区共用石墨底色，目录、警告和错误保持足够的亮度差。 */
const DARK_THEME = {
  background: '#111113',
  foreground: '#E0E0E4',
  cursor: '#F2F2F3',
  cursorAccent: '#111113',
  selectionBackground: 'rgba(139,180,245,0.32)',
  scrollbarSliderBackground: 'rgba(255,255,255,0.18)',
  scrollbarSliderHoverBackground: 'rgba(255,255,255,0.30)',
  scrollbarSliderActiveBackground: 'rgba(255,255,255,0.45)',
  black: '#111113',
  red: '#F47F87',
  green: '#83C99B',
  yellow: '#E3BB77',
  blue: '#80AEF0',
  magenta: '#C6A0EE',
  cyan: '#73C8CD',
  white: '#D4D4D8',
  brightBlack: '#85858F',
  brightRed: '#FFA0A4',
  brightGreen: '#A3E0B7',
  brightYellow: '#F6D79B',
  brightBlue: '#A0CAFF',
  brightMagenta: '#DEBEFF',
  brightCyan: '#96E3E6',
  brightWhite: '#F7F7F8',
};

/** 浅色：Campbell 的浅色变体（Windows Terminal 里 "Campbell Powershell" 的思路）。 */
const LIGHT_THEME = {
  background: '#FFFFFF',
  foreground: '#19202B',
  cursor: '#1267CC',
  cursorAccent: '#FFFFFF',
  selectionBackground: 'rgba(27,120,240,0.22)',
  scrollbarSliderBackground: 'rgba(0,0,0,0.18)',
  scrollbarSliderHoverBackground: 'rgba(0,0,0,0.30)',
  scrollbarSliderActiveBackground: 'rgba(0,0,0,0.45)',
  black: '#1A1A1A',
  red: '#B01818',
  green: '#107C10',
  yellow: '#8A6A00',
  blue: '#0037DA',
  magenta: '#7A1474',
  cyan: '#1E6FAF',
  white: '#767676',
  brightBlack: '#767676',
  brightRed: '#C50F1F',
  brightGreen: '#13A10E',
  brightYellow: '#9C7500',
  brightBlue: '#2554C7',
  brightMagenta: '#881798',
  brightCyan: '#0E7B8B',
  brightWhite: '#4A4A4A',
};

/**
 * 终端字体栈。
 *
 * 第一项是内置的 Nerd Font 子集：普通等宽字体没有 Nerd Font 的私有区码点，
 * 终端里跑 oh-my-posh / starship 这类带图标的提示符时，那些字符会被浏览器
 * 画成彩色方块（tofu）。内置一份子集后这些图标能正常显示。
 *
 * Nerd Font 只覆盖图标区，ASCII 与中文仍由后面的等宽字体渲染。
 */
const FONT_FALLBACK =
  '"Sarasa Mono SC","Noto Sans Mono CJK SC","Source Han Mono SC",' +
  '"WenQuanYi Micro Hei",Menlo,Monaco,"DejaVu Sans Mono","Microsoft YaHei Mono",' +
  'Consolas,monospace';
const FONT_STACK = '"NasWebTermNerd",' + FONT_FALLBACK;

/**
 * 一个标签页 = 一个服务端 PTY 会话。
 *
 * 终端实例延迟创建：标签页第一次被激活时才挂载 DOM，
 * 这样隐藏的标签页不占显存，激活后立刻 fit 到正确尺寸。
 */
export class TerminalSession {
  sid: string | null;
  cmd: string | null;
  title = '';

  private opts: TerminalSessionOpts;
  private ws: WebSocket | null = null;
  private preparingWs: AbortController | null = null;
  private term: Terminal | null = null;
  private fitAddon: FitAddon | null = null;
  private searchAddon: SearchAddon | null = null;
  private ro: ResizeObserver | null = null;
  private sizeFrame: number | null = null;
  private outQueue = new TerminalOutputQueue();
  private writing = false;
  private hasSnapshot = false;
  private needsReplay = false;
  private lastOverload = 0;
  /** 服务端说这是全屏 TUI，客户端要先进入备用屏幕再回放 */
  private pendingAltEnter = false;
  private retry = 0;
  private retryTimer: number | null = null;
  private heartbeatTimer: number | null = null;
  private readyTimer: number | null = null;
  private deleting: { sid: string; promise: Promise<boolean> } | null = null;
  private disposed = false;
  /** 服务端明确拒绝（如会话数超限）：不再自动重连，等用户处理 */
  private fatal = false;
  private state: ConnState = 'offline';
  private lastCols = 0;
  private lastRows = 0;
  /** 当前字号（终端未挂载时也保留，mount 时使用） */
  private fontSizeValue: number;
  private exited = false;
  private restarting = false;

  constructor(opts: TerminalSessionOpts) {
    this.opts = opts;
    this.sid = opts.sid ?? null;
    this.cmd = opts.cmd ?? null;
    this.fontSizeValue = opts.fontSize ?? 14;
  }

  /** DECCKM changes unmodified arrow/Home/End to SS3 in full-screen applications. */
  get applicationCursorKeys(): boolean {
    return this.term?.modes.applicationCursorKeysMode ?? false;
  }

  get connState(): ConnState {
    return this.state;
  }

  get isExited(): boolean {
    return this.exited;
  }

  /** 当前终端行列数（尚未挂载时退回最近一次同步值）。 */
  get size(): { cols: number; rows: number } {
    return {
      cols: this.term?.cols ?? this.lastCols,
      rows: this.term?.rows ?? this.lastRows,
    };
  }

  /** 把终端挂到容器里（第一次激活时调用）。 */
  mount(container: HTMLElement): void {
    if (this.disposed) return;
    if (this.term) {
      this.onVisible();
      return;
    }
    // 重新挂载前先断开旧的观察器，否则会越叠越多
    this.ro?.disconnect();
    this.ro = null;
    // 重连可能恰好遇到后台标签或外层窗口被折叠。open() 需要可测量的
    // 容器；等它真正出现再创建渲染器，不在零尺寸下初始化 WebGL/字宽。
    if (!container.clientWidth || !container.clientHeight) {
      this.ro = new ResizeObserver(() => {
        if (!this.term && container.clientWidth && container.clientHeight) this.mount(container);
      });
      this.ro.observe(container);
      return;
    }
    const fontReady = !document.fonts || document.fonts.check('14px NasWebTermNerd', '\ue0b0');
    const term = new Terminal({
      allowProposedApi: true,
      cursorBlink: true,
      cursorStyle: 'block',
      cursorInactiveStyle: 'outline',
      fontFamily: fontReady ? FONT_STACK : FONT_FALLBACK,
      fontSize: this.fontSizeValue,
      lineHeight: 1.27,
      letterSpacing: 0,
      scrollback: 8000,
      convertEol: false,
      drawBoldTextInBrightColors: true,
      smoothScrollDuration: 0,
      minimumContrastRatio: 1,
      theme: document.documentElement.dataset.theme === 'light' ? LIGHT_THEME : DARK_THEME,
    });

    // 中日韩全角字符宽度（wcwidth 11）——中文界面下对齐才正确
    const unicode11 = new Unicode11Addon();
    term.loadAddon(unicode11);
    if (term.unicode) {
      term.unicode.activeVersion = '11';
    }

    const fitAddon = new FitAddon();
    term.loadAddon(fitAddon);

    // 搜索（Ctrl+Shift+F）：日志里找关键字比翻屏快得多
    // Avoid thousands of DOM decorations for a common term in a long log.
    const searchAddon = new SearchAddon({ highlightLimit: 128 });
    searchAddon.onDidChangeResults(r => this.opts.onSearch?.(r.resultIndex, r.resultCount));
    term.loadAddon(searchAddon);
    this.searchAddon = searchAddon;

    // 日志里的 http(s) 地址可以直接点开（新标签页，不带 opener）
    term.loadAddon(
      new WebLinksAddon((_event, uri) => {
        window.open(uri, '_blank', 'noopener,noreferrer');
      }),
    );

    term.open(container);
    term.loadAddon(new TerminalWheel());
    this.term = term;
    this.fitAddon = fitAddon;

    // 不等字体或显卡初始化即可显示提示符。字体加载后切换 fontFamily，
    // 让 xterm 重新测量字宽/行高，避免「屏幕用新字体，滚动用旧行高」。
    if (!fontReady) {
      void document.fonts.load('14px NasWebTermNerd', '\ue0b0').then(() => {
        if (this.term !== term) return;
        term.options.fontFamily = FONT_STACK;
        this.refreshSize();
      }).catch(() => { /* 保留本机等宽字体 */ });
    }
    void import('@xterm/addon-webgl').then(({ WebglAddon }) => {
      if (this.term !== term) return;
      const webgl = new WebglAddon();
      let dropped = false;
      const restoreDom = () => {
        if (dropped || this.term !== term) return;
        dropped = true;
        webgl.dispose();
        this.onVisible();
      };
      webgl.onContextLoss(restoreDom);
      term.loadAddon(webgl);
      // Some mobile WebViews lose their surface when the NAS desktop replaces
      // its window. Avoid the addon's three-second restoration wait: after the
      // loss event is delivered, paint with DOM without touching the PTY or buffer.
      if (window.matchMedia('(any-pointer: coarse)').matches) {
        term.element?.addEventListener('webglcontextlost', () => queueMicrotask(restoreDom),
          { capture: true, once: true });
      }
      this.onVisible();
    }).catch(() => { /* 浏览器不支持 WebGL 时保留 DOM 渲染 */ });

    // Handle clipboard keys only in the terminal. Without a selection, ordinary
    // Ctrl+C MUST still reach the foreground process as ETX.
    term.attachCustomKeyEventHandler((e) => {
      if (e.type !== 'keydown') return true;
      if (e.ctrlKey && !e.altKey && !e.metaKey && e.key.toLowerCase() === 'c') {
        if (this.opts.onCopyRequest?.(e.shiftKey)) {
          e.preventDefault();
          return false;
        }
      }
      // Ctrl+Shift+V：Windows Terminal 风格的粘贴，走剪贴板 API。
      //
      // API 不可用（HTTP 访问）时**不要**吃掉这个按键：放它过去，
      // 浏览器的原生粘贴就会照常发生（和单独 Ctrl+V 一样能粘）。
      if (e.ctrlKey && e.shiftKey && !e.altKey && (e.key === 'v' || e.key === 'V')) {
        if (this.opts.onPasteRequest?.()) {
          e.preventDefault();
          return false;
        }
        // 没粘成 → 交给浏览器做原生粘贴（不 preventDefault）
        return false;
      }
      // 单独的 Ctrl+V：交给浏览器做**原生粘贴**。
      //
      // xterm 默认把 Ctrl+V 当成「引号插入」（真实终端就是这样，屏幕上会显示 ^V），
      // 并且会 preventDefault 掉按键的默认动作——连带把浏览器的原生粘贴也挡掉了。
      // 这里返回 false 让 xterm 提前退出、不再 preventDefault，
      // 浏览器的 paste 事件就会照常触发，xterm 自己会把它转成 PTY 输入
      // （bracketed paste 也照常处理）。
      // 好处：这条路径不依赖剪贴板 API，HTTP 访问下也能粘。
      if (e.ctrlKey && !e.shiftKey && !e.altKey && !e.metaKey && (e.key === 'v' || e.key === 'V')) {
        return false;
      }
      return true;
    });

    // 右键 = 粘贴（有选中内容时先复制）
    //
    // 剪贴板 API 不可用时（HTTP 访问）**不能**吃掉右键菜单：
    // 浏览器的原生菜单里有「粘贴」，那是 HTTP 下唯一能粘贴的办法。
    term.element?.addEventListener('contextmenu', (e) => {
      if (this.getSelection()) {
        // Keep whitespace and keep selection available if permission is denied.
        if (this.opts.onCopyRequest?.()) e.preventDefault();
      } else if (this.opts.onPasteRequest?.()) {
        e.preventDefault();
      } // HTTP/no read permission: browser's native context menu remains usable.
    });

    // xterm 会先同步触发 onKey，再触发对应的 onData。Shift+F3 等
    // 真实按键的字节恰好长得像光标位置报告，不能仅按内容猜来源。
    let responseLikeKey: string | undefined;
    term.onKey(({ key }) => {
      if (isTerminalResponse(key)) {
        responseLikeKey = key;
        queueMicrotask(() => { responseLikeKey = undefined; });
      }
    });
    term.onData((data) => {
      const fromKey = responseLikeKey === data;
      responseLikeKey = undefined;
      // xterm.js 的查询应答（DA / OSC 颜色）走控制帧，不能当键盘输入。
      if (!fromKey && isTerminalResponse(data)) {
        this.sendTerminalResponse(data);
        return;
      }
      this.sendInput(data);
    });
    term.onBinary((data) => this.sendBinary(data));
    // OSC titles are metadata, not terminal output. A progress TUI may change
    // its title many times in a single parse slice; only the final value can be
    // seen. Avoid one DOM/local-storage scheduling operation per OSC sequence.
    let pendingTitle = '';
    term.onTitleChange(title => {
      // xterm permits multi-MiB OSC payloads. Never forward those unbounded to
      // the tab tooltip or persisted settings; avoid a dangling surrogate.
      if (title) pendingTitle = title.length > 256
        ? title.slice(0, 256).replace(/[\uD800-\uDBFF]$/, '') : title;
    });
    term.onWriteParsed(() => {
      if (!pendingTitle || term !== this.term) return;
      const title = pendingTitle;
      pendingTitle = '';
      if (this.title === title) return;
      this.title = title;
      this.opts.onTitle?.(title);
    });
    this.ro = new ResizeObserver(() => this.scheduleSize());
    this.ro.observe(container);
    // 字体加载或切换渲染器可能改变屏幕像素尺寸，即使工作区自身未变。
    const screen = term.element?.querySelector('.xterm-screen');
    if (screen) this.ro.observe(screen);

    // 先按当前可用区域定好 PTY 尺寸，再交给解析器回放。
    this.refreshSize();
    if (this.needsReplay) {
      this.recoverOutput();
      return;
    }
    this.enterAltScreen();
    this.flush();
  }

  focus(): void {
    this.term?.focus();
  }

  /** Layout and screen observers may both fire after a single change. Keep
   * terminal.resize (which reflows scrollback) outside ResizeObserver delivery. */
  scheduleSize(): void {
    if (this.disposed || this.sizeFrame !== null) return;
    this.sizeFrame = requestAnimationFrame(() => {
      this.sizeFrame = null;
      this.refreshSize();
    });
  }

  /** 标签页重新可见时重新计算尺寸并同步给服务端。 */
  refreshSize(): void {
    const term = this.term;
    if (!term?.element || !this.fitAddon) return;
    // 标签隐藏、窗口最小化、拖拽分隔栏时会短暂出现零尺寸。
    // FitAddon 对零尺寸会返回 2×1；一旦 reflow，8,000 行历史可被挤掉大半。
    if (!term.element.clientWidth || !term.element.clientHeight) return;
    if (term.options.fontSize !== this.fontSizeValue) term.options.fontSize = this.fontSizeValue;
    try {
      const size = this.fitAddon.proposeDimensions();
      if (!size || !(size.cols > 2 && size.rows > 1)) return;
      const cols = Math.min(size.cols, 1000), rows = Math.min(size.rows, 1000);
      if (cols !== term.cols || rows !== term.rows) term.resize(cols, rows);
    } catch {
      return;
    }
    this.refreshOverlayInset(term);
    const { cols, rows } = term;
    if (cols !== this.lastCols || rows !== this.lastRows) {
      this.lastCols = cols;
      this.lastRows = rows;
      this.sendResize(cols, rows);
      this.opts.onSize?.(cols, rows);
    }
  }

  /** 浮层放在最后一个字符行上方，不牺牲一行 PTY 高度。 */
  private refreshOverlayInset(term: Terminal): void {
    const pane = term.element?.closest('.pane.active');
    const workspace = pane?.closest('.workspace');
    const app = workspace?.closest<HTMLElement>('#app');
    const screen = term.element?.querySelector('.xterm-screen');
    if (!workspace || !app || !screen || term.rows <= 0) return;
    const rect = screen.getBoundingClientRect();
    if (rect.height <= 0) return;
    const lastRowTop = rect.bottom - rect.height / term.rows;
    const bottom = Math.ceil(Math.max(0, workspace.getBoundingClientRect().bottom - lastRowTop) + 4);
    const value = String(bottom) + 'px';
    if (app.style.getPropertyValue('--terminal-overlay-bottom') !== value) {
      app.style.setProperty('--terminal-overlay-bottom', value);
    }
  }

  setFontSize(size: number): void {
    // 记住字号，即使终端还没挂载。
    // 否则「先调字号、后打开标签页」的那个标签页会退回创建时的旧字号。
    this.fontSizeValue = size;
    this.refreshSize();
  }

  get fontSize(): number {
    return this.fontSizeValue;
  }

  setTheme(theme: 'dark' | 'light'): void {
    if (!this.term) return;
    this.term.options.theme = theme === 'light' ? LIGHT_THEME : DARK_THEME;
  }

  /** 建立（或重建）WebSocket 连接。 */
  connect(): void {
    if (this.disposed || this.restarting || this.fatal || this.ws || this.retryTimer !== null) return;
    this.setState('connecting');

    if (document.documentElement.dataset.fnGatewayProof === 'required') {
      if (this.preparingWs) return;
      const ctl = this.preparingWs = new AbortController();
      const timeout = window.setTimeout(() => ctl.abort(), 7000);
      void fetch(`${this.opts.base}api/browser-proof`, {signal: ctl.signal, cache: 'no-store'})
        .then(async r => {
          if (!r.ok) throw new Error('gateway');
          const {proof} = await r.json();
          if (typeof proof !== 'string' || !/^[0-9a-f]{64}$/.test(proof)) throw new Error('gateway');
          if (this.preparingWs !== ctl || this.disposed || this.restarting || this.fatal || this.ws) return;
          this.openSocket(['nas-webterm.v1', 'nwt.' + proof]);
        }).catch(() => {
          if (this.preparingWs !== ctl || this.disposed || this.restarting || this.fatal) return;
          this.setState('offline'); this.scheduleRetry();
        }).finally(() => {
          window.clearTimeout(timeout);
          if (this.preparingWs === ctl) this.preparingWs = null;
        });
      return;
    }
    this.openSocket();
  }

  private openSocket(protocols?: string[]): void {
    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const params = new URLSearchParams();
    const requestedSid = this.sid;
    if (requestedSid) params.set('sid', requestedSid);
    // null = server default, '' = user's explicit blank shell, nonempty = preset.
    // Startup applies only to a new PTY; never send it while reattaching.
    if (!requestedSid && this.cmd === '') params.set('shell_only', 'true');
    else if (!requestedSid && this.cmd) params.set('cmd', this.cmd);
    if (this.lastCols) params.set('cols', String(this.lastCols));
    if (this.lastRows) params.set('rows', String(this.lastRows));

    let ws: WebSocket;
    try {
      // 网关注入绝对路径，本地开发回退到 ./；两者都按同源目录解析。
      const path = new URL(`${this.opts.base}api/ws`, location.href).pathname;
      ws = new WebSocket(`${proto}//${location.host}${path}?${params.toString()}`, protocols);
    } catch {
      this.setState('offline');
      this.scheduleRetry();
      return;
    }
    ws.binaryType = 'arraybuffer';
    this.ws = ws;

    // 下面每个回调都要确认「我还是当前这条连接」。
    // 否则旧连接的 onclose 迟到触发时会把**新**连接的引用置空：
    // sendFrame 直接 return，键盘输入被静默丢弃，终端看起来就卡死了。
    const isCurrent = (): boolean => this.ws === ws;
    let ready = false;
    let noteFrame: (() => void) | undefined;

    // OPEN 只完成传输握手。网关仍可能吞掉进程就绪帧，不能无限期显示“连接中”。
    this.readyTimer = window.setTimeout(() => {
      if (!isCurrent() || ready) return;
      if (requestedSid) this.disconnectAndRetry(); // 已知 sid：只续接，不新建
      else this.unconfirmedSession();
    }, READY_TIMEOUT_MS);

    ws.onopen = () => {
      if (!isCurrent()) return;
      // 注意：**这里不重置退避计数**。
      // 只有真正收到 S_READY（服务端认了这个会话）才算一次成功的连接。
      // 如果握手成功就归零，遇到「服务端接受后立刻断开」的情况
      // 退避会永远停在 500ms，多个标签页就是每秒两次的握手风暴。
      if (this.lastCols) this.sendResize(this.lastCols, this.lastRows);
    };

    ws.onmessage = (ev: MessageEvent) => {
      if (!isCurrent()) return;
      const buf = ev.data instanceof ArrayBuffer ? new Uint8Array(ev.data) : null;
      if (!buf || buf.length === 0) return;
      const kind = buf[0];
      const payload = buf.subarray(1);
      noteFrame?.();
      if (kind === S_HEARTBEAT) return;
      if (kind === S_OUTPUT && ready) {
        this.pushOutput(payload);
      } else if (kind === S_READY) {
        try {
          const info = JSON.parse(new TextDecoder().decode(payload)) as ReadyInfo;
          if (ready || typeof info?.sid !== 'string' || !info.sid) return;
          if (this.hasSnapshot) {
            // 同一个 sid 首次恢复时还没有历史，不用销毁刚打开的终端；
            // 真正重连则必须连同待解析数据一起替换，避免重复回放。
            const container = this.term?.element?.parentElement;
            const focused = this.term?.textarea === document.activeElement;
            this.release();
            if (container) this.mount(container);
            if (focused) this.focus();
          }
          ready = true;
          this.clearReadyTimeout();
          this.hasSnapshot = true;
          this.sid = info.sid;
          noteFrame = this.watchHeartbeat(ws, info.heartbeatMs);
          this.setState('online');
          this.exited = false;
          // 持续过载时即使每次握手成功也不能清除退避，否则会形成重连风暴。
          if (Date.now() - this.lastOverload > 30_000) this.retry = 0;
          // 重连到全屏 TUI：回放里如果没带「进入备用屏幕」那个起点，
          // 客户端要先切进去，否则 TUI 的重绘会画到主屏上，画面全乱。
          if (info.needAltEnter) {
            this.pendingAltEnter = true;
            this.enterAltScreen();
          }
          this.opts.onReady?.(info);
        } catch {
          /* 忽略坏帧 */
        }
      } else if (kind === S_EXIT && ready) {
        let code = 0;
        let signal: number | null = null;
        try {
          const info = JSON.parse(new TextDecoder().decode(payload));
          code = Number(info.code ?? 0);
          signal = info.signal ?? null;
        } catch {
          /* 忽略 */
        }
        this.exited = true;
        this.clearHeartbeat();
        this.opts.onExit?.({ code, signal });
        // 进程已经退出：主动断开。
        // 服务端此时也会释放这个会话的客户端连接，
        // 不主动断开的话，这个死会话会一直占着服务端的名额。
        try {
          this.ws?.close();
        } catch {
          /* ignore */
        }
      } else if (kind === S_ERROR) {
        this.handleServerError(payload);
      }
    };

    ws.onerror = () => {
      if (!isCurrent()) return;
      try {
        ws.close();
      } catch {
        /* ignore */
      }
    };

    ws.onclose = () => {
      // 只有当前连接才有资格改动状态：旧连接迟到的 onclose 一律忽略
      if (!isCurrent()) return;
      this.ws = null;
      this.clearReadyTimeout();
      this.clearHeartbeat();
      if (this.disposed || this.fatal) return;
      if (!ready && !requestedSid) {
        this.unconfirmedSession();
        return;
      }
      this.setState('offline');
      if (!this.exited) this.scheduleRetry();
    };
  }

  /**
   * 处理服务端的错误帧。
   *
   * 服务端拒绝（比如会话数已达上限）时，浏览器拿不到 HTTP 状态码，
   * 只能靠这一帧知道原因。收到后**停止重连**：否则会无限指数重试，
   * 终端永远处于 offline，用户也看不到任何原因。
   */
  private handleServerError(payload: Uint8Array): void {
    let code = 'error';
    let message = new TextDecoder().decode(payload);
    try {
      const info = JSON.parse(message) as { code?: string; error?: string };
      code = info.code ?? 'error';
      message = info.error ?? message;
    } catch {
      /* 不是 JSON 就原样显示 */
    }
    this.failConnection(message, code);
  }

  private unconfirmedSession(): void {
    // 服务端可能已经启动过 shell / 启动命令，只是确认帧没有到。自动重试会再启动一份。
    this.failConnection('没有收到新终端的就绪确认。请先检查已出现的其他会话，再决定是否点击标签页圆点重试。', 'ready_timeout');
  }

  private failConnection(message: string, code: string): void {
    this.fatal = true;
    this.disconnectSocket();
    this.setState('offline');
    if (this.opts.onError) this.opts.onError(message, code);
    else this.writeSystemLine(`\x1b[31m${message}\x1b[0m\n`);
  }

  /**
   * 关闭会话。
   *
   * deleteSession = true 时同时 DELETE 服务端会话：服务端会杀掉 PTY 里的
   * shell 及其子进程，内存/进程立即释放。只有会话已经明确不在服务端
   * （例如服务重启后同步清理）才传 false，避免一次无意义的 404 请求。
   */
  async close(deleteSession = true): Promise<void> {
    const sid = this.sid;
    this.sid = null;
    // 删除请求可能经历多轮重试，不要让不可见的终端继续解析或占用显存。
    this.dispose();
    if (sid && deleteSession) {
      await this.deleteSession(sid);
    }
  }

  /**
   * 删除服务端会话（关掉标签页 / 重启时用）。
   *
   * 会话删不掉是有代价的：服务端只在「有空闲回收时间」或者「客户端都断开
   * 且会话已结束」时才会回收它。删不掉就会一直占着 max_sessions 的名额，
   * 几个标签页就能把名额占满，整个应用变成 429。
   * 所以这里失败要重试；404 说明会话本来就不存在，同样算成功。
   */
  private deleteSession(sid: string): Promise<boolean> {
    // 同时点击“重启”和“关闭”时，不要让同一个 sid 承担两组删除重试。
    if (this.deleting?.sid === sid) return this.deleting.promise;
    const promise = this.deleteWithRetry(sid).finally(() => {
      if (this.deleting?.promise === promise) this.deleting = null;
    });
    this.deleting = { sid, promise };
    return promise;
  }

  private async deleteWithRetry(sid: string): Promise<boolean> {
    const url = `${this.opts.base}api/sessions/${encodeURIComponent(sid)}`;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        const res = await withRequestTimeout(signal => fetch(url, {
          method: 'DELETE',
          credentials: 'same-origin',
          signal,
        }), DELETE_TIMEOUT_MS);
        if (res.ok || res.status === 404) return true;
        if (res.status >= 400 && res.status < 500 && res.status !== 408 && res.status !== 429) return false;
      } catch {
        /* 网络抖动，退避后重试 */
      }
      if (attempt < 2) await new Promise((r) => window.setTimeout(r, 300 * (attempt + 1)));
    }
    return false;
  }

  dispose(): void {
    this.disposed = true;
    if (this.retryTimer !== null) {
      window.clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
    this.disconnectSocket();
    this.release();
  }

  /** 释放本地资源：观察器、终端实例、输出缓冲。 */
  private release(): void {
    if (this.sizeFrame !== null) cancelAnimationFrame(this.sizeFrame);
    this.sizeFrame = null;
    this.ro?.disconnect();
    this.ro = null;
    this.term?.dispose();
    this.term = null;
    this.fitAddon = null;
    this.searchAddon = null;
    this.outQueue.clear();
    this.writing = false;
    this.needsReplay = false;
    this.hasSnapshot = false;
    this.pendingAltEnter = false;
  }

  /** 重启会话：丢弃旧 PTY，向服务端申请一个新的。 */
  async restart(): Promise<void> {
    if (this.restarting || this.disposed) return;
    this.restarting = true;
    if (this.retryTimer !== null) {
      window.clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
    // 先把引用摘掉再关：旧连接迟到的 onclose 会发现「自己已经不是当前连接」，
    // 于是直接忽略，不会把新连接的状态搅乱。
    this.disconnectSocket();
    this.setState('offline');
    // 旧会话必须删掉。
    // 只把 sid 置空然后重连的话，旧会话会留在服务端没人认领：
    // 服务端的空闲回收要靠 idle-minutes（默认 0 = 不回收），
    // 点几次「重启」就把 max_sessions 的名额占满，之后谁也建不了会话。
    const oldSid = this.sid;
    const released = !oldSid || await this.deleteSession(oldSid);
    this.restarting = false;
    if (this.disposed) return;
    if (!released) {
      this.opts.onError?.('旧会话未确认释放，请稍后重试', 'restart_failed');
      this.connect();
      return;
    }
    this.sid = null;
    // 用户主动重启 = 重新给一次机会（之前可能是被服务端拒绝的）
    this.fatal = false;
    this.exited = false;
    this.retry = 0;
    this.lastOverload = 0;
    const container = this.term?.element?.parentElement;
    this.release();
    if (container) this.mount(container);
    this.connect();
  }

  /** 往终端写一行系统提示（不经过 PTY）。 */
  writeSystemLine(text: string): void {
    this.pushOutput(new TextEncoder().encode(text));
  }

  /** 直接往 PTY 写一段输入（AI 用来清行 / 回填命令）。 */
  writeInput(data: string): void {
    if (data) this.sendInput(data);
  }

  /** 当前选中的文字（右键复制 / Ctrl+Shift+C 用）。 */
  getSelection(): string {
    return this.term?.getSelection() ?? '';
  }

  /** 选中全部（供自动化测试与「全选复制」用）。 */
  selectAll(): void {
    this.term?.selectAll();
  }

  clearSelection(): void {
    this.term?.clearSelection();
  }

  /**
   * 在当前终端里查找文本。返回是否命中（供状态栏 / 自动化验证断言）。
   *
   * `backward` = 往回找；`incremental` = 输入过程中即时跳转（不累积装饰）。
   */
  searchFind(query: string, backward = false, incremental = false, caseSensitive = false, wholeWord = false): boolean {
    const addon = this.searchAddon;
    if (!addon) return false;
    if (!query) {
      addon.clearDecorations();
      return false;
    }
    const options = { caseSensitive, wholeWord, regex: false, incremental, decorations: {
      matchBorder: '#a97923', matchOverviewRuler: '#a97923',
      activeMatchBorder: '#649afd', activeMatchColorOverviewRuler: '#649afd',
    } };
    return backward ? addon.findPrevious(query, options) : addon.findNext(query, options);
  }

  /** 清掉搜索高亮。 */
  searchClear(): void {
    this.searchAddon?.clearDecorations();
    this.term?.clearSelection();
  }

  /**
   * 粘贴一段文本。
   *
   * 走 xterm 的 paste 而不是直接写 PTY：xterm 会按 bracketed paste 模式
   * 包裹内容，多行粘贴不会被 shell 逐行当成回车执行。
   */
  paste(text: string): void {
    if (!this.term || !text) return;
    this.term.paste(text);
  }

  /**
   * 进入备用屏幕（全屏 TUI 用的那块屏幕）。
   *
   * 必须在回放内容之前执行：如果 TUI 的重绘字节被灌到主屏上，
   * 光标定位会画到错误的位置，整个界面就是乱的。
   */
  private enterAltScreen(): void {
    if (!this.pendingAltEnter || !this.term) return;
    if (this.term.buffer.active.type === 'alternate') {
      // 已经在备用屏幕里了，不用再切
      this.pendingAltEnter = false;
      return;
    }
    this.pendingAltEnter = false;
    this.term.write('\x1b[?1049h');
  }

  /**
   * xterm 的隐藏输入框。
   *
   * 浏览器的原生粘贴（Ctrl+V）是把内容 paste 到这个 textarea 上、xterm 再转发给 PTY，
   * 这条路**不需要任何权限**，HTTP 下照样能用。execCommand('paste') 也依赖它。
   */
  get textarea(): HTMLTextAreaElement | null {
    return (this.term?.element?.querySelector('textarea') as HTMLTextAreaElement | null) ?? null;
  }

  /** Snapshot just the displayed rows; never reveal hidden scrollback by default. */
  viewportText(): string {
    if (!this.term) return '';
    const buf = this.term.buffer.active;
    const end = Math.min(buf.length, buf.viewportY + this.term.rows);
    const cell = buf.getNullCell();
    let text = '';
    for (let i = buf.viewportY; i < end; i += 1) {
      const line = buf.getLine(i);
      if (!line) continue;
      if (i > buf.viewportY && !line.isWrapped) text += '\n';
      // Limit to *displayed* columns after a resize. Do not reveal ANSI-concealed cells.
      let row = '';
      for (let col = 0; col < this.term.cols && col < line.length; col++) {
        const c = line.getCell(col, cell);
        if (c && c.getWidth() > 0) row += c.isInvisible() ? ' '.repeat(c.getWidth()) : c.getChars() || ' ';
      }
      text += i + 1 < end && buf.getLine(i + 1)?.isWrapped ? row : row.trimEnd();
    }
    return text;
  }

  /** 当前可见区域的纯文本内容（供自动化验证使用）。 */
  bufferText(): string {
    if (!this.term) return '';
    const buf = this.term.buffer.active;
    const lines: string[] = [];
    for (let i = 0; i < buf.length; i += 1) {
      const line = buf.getLine(i);
      if (line) lines.push(line.translateToString(true));
    }
    return lines.join('\n');
  }

  // ---------------------------------------------------------------- internals

  private setState(state: ConnState): void {
    if (this.state === state) return;
    this.state = state;
    this.opts.onState?.(state);
  }

  private scheduleRetry(): void {
    if (this.disposed || this.fatal || this.retryTimer !== null) return;
    const delay = Math.min(8000, 500 * Math.pow(2, this.retry));
    this.retry += 1;
    this.retryTimer = window.setTimeout(() => {
      this.retryTimer = null;
      this.connect();
    }, delay);
  }

  /**
   * JS 拿不到协议层 Ping。新版服务端声明了应用层心跳后才启用检测；
   * 收不到帧时保留 sid 并重新连接，不杀掉原 PTY，也不重放输入。
   */
  private watchHeartbeat(ws: WebSocket, interval: number | undefined): (() => void) | undefined {
    this.clearHeartbeat();
    if (typeof interval !== 'number' || !Number.isFinite(interval) || interval < 1_000 || interval > 60_000) {
      return;
    }
    const timeout = interval * 3 + 5_000;
    let lastFrame = performance.now();
    let confirming = false;
    const check = (): void => {
      this.heartbeatTimer = null;
      if (this.ws !== ws || this.disposed || this.exited || this.fatal) return;
      const now = performance.now();
      // 浏览器可能挂起后台 JS。恢复后先给已排队的消息机会，避免误断健康连接。
      if (document.hidden) {
        lastFrame = now;
        confirming = false;
      }
      const remaining = timeout - (now - lastFrame);
      if (remaining > 0) {
        this.heartbeatTimer = window.setTimeout(check, remaining);
      } else if (!confirming) {
        confirming = true;
        this.heartbeatTimer = window.setTimeout(check, 1_000);
      } else {
        this.disconnectAndRetry();
      }
    };
    this.heartbeatTimer = window.setTimeout(check, timeout);
    return () => {
      lastFrame = performance.now();
      confirming = false;
    };
  }

  private clearHeartbeat(): void {
    if (this.heartbeatTimer === null) return;
    window.clearTimeout(this.heartbeatTimer);
    this.heartbeatTimer = null;
  }

  private pushOutput(data: Uint8Array): void {
    if (this.disposed || this.needsReplay || !data.length) return;
    if (this.term && !this.writing && !this.outQueue.byteLength && data.length <= WRITE_CHUNK_BYTES) {
      this.writeChunk(this.term, data);
      return;
    }
    if (!this.outQueue.enqueue(data)) {
      // Never truncate in the middle of UTF-8 or a VT instruction. Ask the same
      // session for a fresh bounded snapshot instead; do not create a new PTY.
      this.outQueue.clear();
      this.needsReplay = true;
      if (this.term?.element?.clientWidth && !document.hidden) this.recoverOutput();
      return;
    }
    this.flush();
  }

  /** xterm.write 是异步的。最多一个解析块在途，不依赖后台会暂停的 rAF。 */
  private flush(): void {
    if (!this.term || this.writing) return;
    const page = this.outQueue.take();
    if (!page) return;
    const chunk = page.used === page.bytes.length ? page.bytes : page.bytes.subarray(0, page.used);
    this.writeChunk(this.term, chunk, page);
  }

  private writeChunk(term: Terminal, chunk: Uint8Array, page?: ReturnType<TerminalOutputQueue['take']>): void {
    this.writing = true;
    term.write(chunk, () => {
      if (term !== this.term || this.disposed) return; // 旧连接的尾回调
      if (page) this.outQueue.recycle(page);
      this.writing = false;
      this.flush();
    });
  }

  private recoverOutput(): void {
    if (!this.needsReplay || !this.sid || this.exited || this.fatal || this.disposed) return;
    this.needsReplay = false;
    const now = Date.now();
    if (now - this.lastOverload > 30_000) this.retry = 0;
    this.lastOverload = now;
    this.disconnectAndRetry();
  }

  private clearReadyTimeout(): void {
    if (this.readyTimer === null) return;
    window.clearTimeout(this.readyTimer);
    this.readyTimer = null;
  }

  private disconnectSocket(): void {
    this.preparingWs?.abort(); this.preparingWs = null;
    const ws = this.ws;
    this.ws = null;
    this.clearReadyTimeout();
    this.clearHeartbeat();
    try { ws?.close(); } catch { /* 连接已断开 */ }
  }

  private disconnectAndRetry(): void {
    this.disconnectSocket();
    this.setState('offline');
    this.scheduleRetry();
  }

  /** 标签页重新可见：把积压的输出尽快刷出去，并同步一次尺寸。 */
  onVisible(): void {
    this.refreshSize();
    if (!this.term?.element?.clientWidth || document.hidden) return;
    if (this.needsReplay) this.recoverOutput();
    this.flush();
    this.term.refresh(0, this.term.rows - 1);
  }

  private sendInput(data: string): void {
    if (!data) return;
    const bytes = new TextEncoder().encode(data);
    this.sendFrame(C_INPUT, bytes);
  }

  /** 发送终端自动应答（DA/OSC 查询），由后端校验接收者后决定是否写 PTY。 */
  private sendTerminalResponse(data: string): void {
    if (!data) return;
    const bytes = new TextEncoder().encode(data);
    this.sendFrame(C_TERM_RESPONSE, bytes);
  }

  /** 8 位鼠标等原始字节流（xterm 的 onBinary 给的是 latin1 字符串）。 */
  private sendBinary(data: string): void {
    if (!data) return;
    const bytes = new Uint8Array(data.length);
    for (let i = 0; i < data.length; i++) bytes[i] = data.charCodeAt(i) & 0xff;
    this.sendFrame(C_INPUT, bytes);
  }

  private sendResize(cols: number, rows: number): void {
    this.sendFrame(C_RESIZE, new TextEncoder().encode(JSON.stringify({ cols, rows })));
  }

  private sendFrame(kind: number, payload: Uint8Array): void {
    if (this.disposed) return;
    const ws = this.ws;
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    // 传输握手完成不代表会话已就绪。此时只允许同步尺寸，不能写入输入。
    if (kind !== C_RESIZE && this.state !== 'online') return;
    const frame = new Uint8Array(payload.length + 1);
    frame[0] = kind;
    frame.set(payload, 1);
    try {
      ws.send(frame);
    } catch {
      // 发送失败说明这条连接已经废了：关掉它，让 onclose 触发重连。
      // 不这么做的话输入会被静默丢弃，用户只会觉得「终端卡住了」。
      try {
        ws.close();
      } catch {
        /* ignore */
      }
    }
  }
}
