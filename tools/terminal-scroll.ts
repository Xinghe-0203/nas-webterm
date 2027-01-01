import type { TerminalSession } from '../web/src/terminal.ts';

/**
 * 由 verify-tabs.mjs 在真实浏览器里调用。使用同一份打包后的 TerminalSession，
 * 独立挂一个不连接 WS 的本地终端，测试输出不会打进用户的 PTY 或回放历史。
 */
export async function* terminalScrollChecks() {
  const app = (window as unknown as { __webterm__: { activeSession(): TerminalSession } }).__webterm__;
  const Session = app.activeSession().constructor as typeof TerminalSession;
  const titles: string[] = [];
  const session = new Session({ base: './', onTitle: title => titles.push(title) });
  const pane = document.createElement('div');
  pane.className = 'pane active';
  pane.style.zIndex = '10000';
  document.body.appendChild(pane);
  const checks: [string, boolean, string][] = [];
  const render = () => new Promise<void>(resolve =>
    requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
  const drain = async () => {
    const until = performance.now() + 10_000;
    do {
      await render();
      if (performance.now() > until) throw new Error('终端输出队列没有排空');
    } while (session['writing'] || session['outQueue'].byteLength);
  };
  try {
    session.mount(pane);
    await document.fonts.ready;
    const term = session['term']!;
    const screen = pane.querySelector<HTMLElement>('.xterm-screen')!;
    const top = () => {
      const b = term.buffer.active;
      return Number(b.getLine(b.viewportY)?.translateToString(true).match(/^row-(\d+)/)?.[1]);
    };
    const check = (name: string, ok: boolean) => checks.push([
      name, ok, JSON.stringify({ top: top(), cols: term.cols, rows: term.rows, scrollback: term.buffer.normal.baseY }),
    ]);
    // One small parser write models many changing progress titles emitted at
    // once. Unlike PTY text, intermediate invisible titles are not actionable.
    const finalTitle = 'A'.repeat(255) + '🌙' + 'z'.repeat(90);
    session.writeSystemLine(Array.from({length: 800}, (_, i) => '\x1b]2;build-' + i + '\x07').join('')
      + '\x1b]2;' + finalTitle + '\x07');
    await drain();
    check('同一解析批次只发布最后的标题，长标题截断后保留完整字符',
      titles.length === 1 && titles[0] === 'A'.repeat(255));
    session.writeSystemLine('\x1b]2;' + finalTitle + '\x07');
    await drain();
    check('重复标题不会再次重写标签或触发持久化', titles.length === 1);
    let seq = 0;
    const emit = (count: number) => session.writeSystemLine(
      Array.from({ length: count }, () => 'row-' + (++seq) + '  终端历史记录\r\n').join(''));
    // 交还给 CDP 发送真实滚轮事件。Chromium 里手造 WheelEvent 的
    // wheelDeltaY 方向与物理滚轮不同，不能作为滚轮回归依据。
    const wheel = (deltaY: number) => {
      const rect = screen.getBoundingClientRect();
      return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2, deltaX: 0, deltaY };
    };
    emit(8420);
    await drain();
    check('满缓冲区时末行、末列没有被面板内边距裁掉',
      term.buffer.normal.baseY === 8000 && screen.clientWidth <= term.element!.clientWidth &&
      screen.clientHeight <= term.element!.clientHeight);
    const last = top();
    yield wheel(-360);
    await render();
    const reading = top();
    check('8,000 行回滚记录可以用滚轮向上翻阅', reading < last);
    emit(50);
    await drain();
    check('阅读历史时实时输出不抢滚动', top() === reading);
    pane.classList.remove('active');
    emit(80);
    await drain();
    pane.classList.add('active');
    session.mount(pane);
    await render();
    check('后台新增 80 行，切回后仍然保留原来阅读的位置', top() === reading);
    yield wheel(-360);
    await render();
    const earlier = top();
    yield wheel(-360);
    await render();
    check('切回后的前两次上滚不失效、不跳向相反方向', earlier < reading && top() < earlier);
    const beforeDown = top();
    yield wheel(360);
    await render();
    check('下滚能返回较新内容', top() > beforeDown);
    const beforeCollapse = top();
    const { cols, rows } = term;
    pane.style.cssText = 'inset:auto; width:1px; height:1px';
    session.refreshSize();
    await render();
    pane.style.cssText = 'z-index:10000';
    session.onVisible();
    await render();
    check('窗口短暂折叠为 1px 不破坏行列数或截断历史',
      top() === beforeCollapse && term.cols === cols && term.rows === rows && term.buffer.normal.baseY === 8000);

    // 回放恰好为旧上限 4 MiB 时，同一帧又收到实时内容。NUL 不会移动光标，
    // 因此可以验证最前面的切屏指令与最后的跨帧中文都被完整解析。
    session.writeSystemLine('\x1b[?1049h\x1b[2J\x1b[H');
    session['pushOutput'](new Uint8Array(4 * 1024 * 1024));
    const bytes = new TextEncoder().encode('已恢复');
    session['pushOutput'](bytes.subarray(0, 1));
    session['pushOutput'](bytes.subarray(1));
    await drain();
    check('4 MiB 回放与实时输出相接时保留备用屏入口和完整 UTF-8',
      term.buffer.active.type === 'alternate' && session.bufferText().includes('已恢复'));
    // These are real CDP wheel inputs on the rendered terminal. Observe both
    // xterm input paths, not simulated app state: SGR uses onData and legacy
    // reports can use onBinary. No PTY is attached to this isolated terminal.
    const input: string[] = [];
    term.onData(bytes => input.push(bytes));
    term.onBinary(bytes => input.push(bytes));
    yield wheel(-360);
    yield wheel(360);
    await render();
    check('备用屏未订阅鼠标：双向滚动不注入方向键或其他输入',
      input.length === 0);
    check('没有应用滚动能力时显示内联启动提示', !!pane.querySelector('.term-wheel-hint'));
    input.length = 0;
    session.writeSystemLine('\x1b[?9h');
    await drain();
    yield wheel(-360);
    await render();
    check('X10 仅订阅点击，也不会把滚轮变成历史输入',
      term.modes.mouseTrackingMode === 'x10' && input.length === 0);
    input.length = 0;
    session.writeSystemLine('\x1b[?9l');
    await drain();
    yield { ...wheel(-360), modifiers: 1 }; // CDP Alt
    await render();
    check('明确按住 Alt 的备用屏滚轮仍可发送方向键', input.join('') === '\x1b[A');
    input.length = 0;
    session.writeSystemLine('\x1b[?1000h\x1b[?1006h');
    await drain();
    yield wheel(-360);
    yield wheel(360);
    await render();
    check('应用接管滚轮时保留 SGR 坐标和双向滚动报告',
      input.length === 2 && /^\x1b\[<64;\d+;\d+M$/.test(input[0]) && /^\x1b\[<65;\d+;\d+M$/.test(input[1]));
    session.writeSystemLine('\x1b[?1006l\x1b[?1000l');
    session.writeSystemLine('\x1b[?1049l');
    await drain();
    const normal = top();
    yield wheel(-360);
    await render();
    check('退出全屏 TUI 后普通屏仍可滚动', term.buffer.active.type === 'normal' && top() < normal);
    return checks;
  } finally {
    session.dispose();
    pane.remove();
  }
}
