import type { IDisposable, ITerminalAddon, Terminal } from '@xterm/xterm';

/**
 * xterm 6 sends Up/Down for wheel events on an alternate buffer without a
 * wheel-reporting protocol. Those are *input*, not scrollback: at a Codex
 * prompt they recall submitted messages. Never infer the foreground program
 * from its title. Its active buffer and DEC mouse mode are authoritative.
 */
export class TerminalWheel implements ITerminalAddon {
  private hint?: HTMLElement;
  private bufferChange?: IDisposable;
  private timer?: number;
  private nextHintAt = 0;

  activate(term: Terminal): void {
    this.bufferChange = term.buffer.onBufferChange(() => {
      this.hint?.remove();
      window.clearTimeout(this.timer);
      this.nextHintAt = 0;
    });
    term.attachCustomWheelEventHandler(event => {
      if (term.buffer.active.type !== 'alternate') return true;
      const mode = term.modes.mouseTrackingMode;
      // X10 reports only button presses (not wheel). VT200/drag/any have
      // their own wheel protocol; leave encoding and fractional deltas to xterm.
      if (mode !== 'none' && mode !== 'x10') return true;
      if (!event.deltaY || event.ctrlKey || event.metaKey) return false;
      if (event.altKey && !event.shiftKey) return true; // explicit legacy arrow navigation
      event.preventDefault();
      if (performance.now() >= this.nextHintAt && term.element?.parentElement) {
        this.nextHintAt = performance.now() + 15_000;
        this.hint ??= document.createElement('div');
        this.hint.className = 'term-wheel-hint';
        this.hint.setAttribute('role', 'status');
        this.hint.textContent = '程序未启用滚轮。需要滚动 Codex 历史？从「＋」旁菜单新开「Codex（可滚动历史）」。Alt + 滚轮可发送方向键。';
        term.element.parentElement.append(this.hint);
        this.timer = window.setTimeout(() => this.hint?.remove(), 6500);
      }
      return false;
    });
  }

  dispose(): void {
    this.bufferChange?.dispose();
    window.clearTimeout(this.timer);
    this.hint?.remove();
  }
}
