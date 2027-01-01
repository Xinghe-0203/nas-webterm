import './touch-keys.css';

type Modifier = 'Ctrl' | 'Alt' | 'Shift';
export type Modifiers = ReadonlySet<Modifier>;

const cursor: Record<string, string> = {
  ArrowUp: 'A', ArrowDown: 'B', ArrowRight: 'C', ArrowLeft: 'D', Home: 'H', End: 'F',
};
const tilde: Record<string, string> = { Insert: '2', Delete: '3', PageUp: '5', PageDown: '6' };
const esc = '\x1b';

/** Encode only explicit user keys. Never rewrite onData, terminal responses, IME or pasted text. */
export function touchSequence(key: string, mods: Modifiers, applicationCursor: boolean): string | null {
  const ctrl = mods.has('Ctrl'), alt = mods.has('Alt'), shift = mods.has('Shift');
  const param = 1 + Number(shift) + 2 * Number(alt) + 4 * Number(ctrl);
  if (/^F(?:[1-9]|1[0-2])$/.test(key)) {
    const f = Number(key.slice(1)) - 1;
    if (f < 4) return esc + (param === 1 ? 'O' : '[1;' + param) + 'PQRS'[f];
    return esc + '[' + [15, 17, 18, 19, 20, 21, 23, 24][f - 4] + (param === 1 ? '' : ';' + param) + '~';
  }
  if (Object.prototype.hasOwnProperty.call(cursor, key)) {
    return param === 1 ? esc + (applicationCursor ? 'O' : '[') + cursor[key] : esc + '[1;' + param + cursor[key];
  }
  if (Object.prototype.hasOwnProperty.call(tilde, key)) return esc + '[' + tilde[key] + (param === 1 ? '' : ';' + param) + '~';
  if (key === 'Tab' && shift && !ctrl && !alt) return esc + '[Z';
  if (['Escape', 'Tab', 'Enter', 'Backspace'].includes(key)) {
    if (ctrl || shift) return null;
    return (alt ? esc : '') + ({ Escape: esc, Tab: '\t', Enter: '\r', Backspace: '\x7f' }[key] ?? '');
  }
  if (!/^[ -~]$/.test(key)) return null;
  const plainSymbols = "`1234567890-=[]\\;',./";
  const shiftSymbols = '~!@#$%^&*()_+{}|:"<>?';
  const symbol = plainSymbols.indexOf(key);
  let ch = shift ? (symbol < 0 ? key.toUpperCase() : shiftSymbols[symbol]) : key;
  if (ctrl) {
    // Classic terminal control bytes: Ctrl+A..Z, Ctrl+Space, Ctrl+[ through Ctrl+_.
    const code = key.toUpperCase().charCodeAt(0);
    if (key === ' ') ch = '\x00';
    else if (code >= 64 && code <= 95) ch = String.fromCharCode(code & 31);
    else return null;
  }
  return (alt ? esc : '') + ch;
}

interface KeyTarget {
  readonly applicationCursorKeys: boolean;
  readonly textarea: HTMLTextAreaElement | null | undefined;
  focus(): void;
  writeInput(text: string): void;
}

const keys = [
  ['Interrupt', 'Ctrl+C', '中断前台程序（不复制）'], ['Escape', 'Esc', '退出键'],
  ['Tab', 'Tab', '制表键'], ['Ctrl', 'Ctrl', '组合 Ctrl 键'], ['Shift', 'Shift', '组合 Shift 键'],
  ['Alt', 'Alt', '组合 Alt 键'], ['ArrowLeft', '←', '向左'], ['ArrowDown', '↓', '向下'],
  ['ArrowUp', '↑', '向上'], ['ArrowRight', '→', '向右'], ['PageUp', 'PgUp', '向上翻页'],
  ['PageDown', 'PgDn', '向下翻页'], ['Home', 'Home', '行首'], ['End', 'End', '行尾'],
  ['Enter', 'Enter', '回车'], ['Backspace', '⌫', '退格'], ['Delete', 'Del', '删除'],
  ['Keyboard', '键盘', '打开终端输入键盘'],
  ...Array.from({length: 12}, (_, i) => [`F${i+1}`, `F${i+1}`, `功能键 F${i+1}`]),
];

export class TouchKeys {
  private target: KeyTarget | null = null;
  private hasTab = false;
  // Opt in for this page, including on touch screens. Tab and viewport changes
  // must not reopen a strip the user deliberately hid.
  private expanded = false;
  private toggle = document.getElementById('touch-keys-toggle') as HTMLButtonElement;
  private mods = new Set<Modifier>();
  private root = document.getElementById('touch-keys')!;
  private row = document.getElementById('touch-key-row')!;
  private letters = document.getElementById('touch-letters')!;
  private label = document.getElementById('touch-combo-label')!;

  constructor(panes: HTMLElement) {
    const add = (parent: HTMLElement, key: string, label: string, description: string) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.textContent = label;
      b.dataset.touchKey = key;
      b.title = description;
      b.setAttribute('aria-label', label === description ? label : label + '：' + description);
      parent.appendChild(b);
    };
    for (const [key, label, description] of keys) add(this.row, key, label, description);
    // Android IMEs do not reliably send keydown/beforeinput during composition. Provide actual
    // buttons for every control letter instead of guessing what a committed string meant.
    for (const key of 'cadlzruwsebfghijkmnopqtvxy @[\\]^_') {
      add(this.letters, key, key === ' ' ? 'Space' : key.toUpperCase(), key === ' ' ? '空格' : key.toUpperCase());
    }
    this.toggle.addEventListener('mousedown', e => e.preventDefault());
    this.toggle.addEventListener('click', () => {
      this.expanded = !this.expanded;
      this.reset();
      this.render();
    });
    // Keep the terminal textarea/IME focused for pointer input without blocking horizontal swipes.
    this.root.addEventListener('mousedown', e => e.preventDefault());
    this.root.addEventListener('click', e => {
      const b = (e.target as HTMLElement).closest<HTMLButtonElement>('[data-touch-key]');
      if (!b || b.disabled || !this.target) return;
      const key = b.dataset.touchKey!;
      if (key === 'Ctrl' || key === 'Shift' || key === 'Alt') {
        if (this.mods.has(key)) this.mods.delete(key); else this.mods.add(key);
        this.render();
      } else if (key === 'Keyboard') {
        this.target.focus();
      } else if (key === 'Interrupt') {
        this.reset();
        this.target.writeInput('\x03');
      } else {
        this.send(key);
      }
    });
    // Explicitly armed modifier + next physical key / simple soft keyboard insertion only.
    // Real modifier shortcuts (including copy), pasted text, and composition remain native.
    panes.addEventListener('keydown', e => {
      if (this.root.hidden || !this.mods.size || e.target !== this.target?.textarea) return;
      if (e.isComposing || e.keyCode === 229) return; // use cancellable beforeinput, or key strip
      if (e.ctrlKey || e.altKey || e.metaKey || e.shiftKey || !e.cancelable) { this.reset(); return; }
      if (!this.send(e.key)) {
        this.reset();
        // An unsupported chord must not accidentally submit a plain Enter.
        if (e.key.length !== 1 && !keys.some(([k]) => k === e.key)) return;
      }
      e.preventDefault();
      e.stopImmediatePropagation();
    }, true);
    panes.addEventListener('beforeinput', e => {
      if (this.root.hidden || !this.mods.size || e.target !== this.target?.textarea) return;
      if (!e.isComposing && e.cancelable && e.inputType === 'insertText' && e.data && /^[ -~]$/.test(e.data)) {
        if (!this.send(e.data)) this.reset();
        e.preventDefault(); e.stopImmediatePropagation();
      } else this.reset();
    }, true);
    for (const type of ['paste', 'compositionstart', 'drop']) panes.addEventListener(type, () => this.reset(), true);
    document.addEventListener('focusin', e => {
      if (e.target !== this.target?.textarea && !this.root.contains(e.target as Node)) this.reset();
    });
    window.addEventListener('blur', () => this.reset());
    document.addEventListener('visibilitychange', () => { if (document.hidden) this.reset(); });
    const app = this.root.closest<HTMLElement>('#app')!;
    // Keep the existing mobile clipboard notice above, not across, the last terminal row.
    new ResizeObserver(() => app.style.setProperty('--touch-keys-height', this.root.offsetHeight + 'px'))
      .observe(this.root);
    // CSS dvh is authoritative, including inside the fnOS desktop iframe. Only
    // constrain it for an unzoomed visual viewport smaller than its own layout
    // viewport (e.g. the Android IME). Never carry those pixels through zoom,
    // desktop-site mode, orientation changes or a page restored from cache.
    const vv = window.visualViewport;
    let viewportFrame: number | null = null;
    const fitKeyboard = () => {
      viewportFrame = null;
      const { clientWidth: w, clientHeight: h } = document.documentElement;
      const value = vv && Math.abs(vv.scale - 1) < .01 && Math.abs(vv.width - w) < 2 &&
        vv.height > 0 && vv.height + 1 < h ? Math.floor(vv.height) + 'px' : '';
      if (app.style.getPropertyValue('--touch-viewport-height') !== value) {
        if (value) app.style.setProperty('--touch-viewport-height', value);
        else app.style.removeProperty('--touch-viewport-height');
      }
    };
    const scheduleViewport = () => {
      if (viewportFrame === null) viewportFrame = requestAnimationFrame(fitKeyboard);
    };
    vv?.addEventListener('resize', scheduleViewport);
    window.addEventListener('resize', scheduleViewport);
    window.addEventListener('pageshow', scheduleViewport);
    document.addEventListener('visibilitychange', () => { if (!document.hidden) scheduleViewport(); });
    fitKeyboard();
    this.render();
  }

  setTarget(target: KeyTarget | null, hasTab: boolean): void {
    if (this.target === target && this.hasTab === hasTab) return;
    this.hasTab = hasTab;
    this.target = target;
    this.mods.clear();
    this.render();
  }

  private reset(): void {
    if (!this.mods.size) return;
    this.mods.clear();
    this.render();
  }

  private send(key: string): boolean {
    if (!this.target) return false;
    const seq = touchSequence(key, this.mods, this.target.applicationCursorKeys);
    if (seq === null) return false;
    this.target.writeInput(seq);
    this.reset();
    return true;
  }

  private render(): void {
    const visible = this.hasTab && this.expanded;
    this.root.hidden = !visible;
    this.toggle.disabled = !this.hasTab;
    this.toggle.setAttribute('aria-expanded', String(visible));
    this.toggle.title = visible ? '隐藏终端快捷键栏' : '显示终端快捷键栏';
    this.letters.hidden = this.mods.size === 0;
    this.label.textContent = [...this.mods].join('+') + ' +';
    for (const b of this.root.querySelectorAll<HTMLButtonElement>('[data-touch-key]')) {
      const k = b.dataset.touchKey!;
      const modifier = k === 'Ctrl' || k === 'Alt' || k === 'Shift';
      if (modifier) b.setAttribute('aria-pressed', String(this.mods.has(k)));
      b.disabled = !this.target || (!modifier && !['Keyboard', 'Interrupt'].includes(k) &&
        touchSequence(k, this.mods, this.target.applicationCursorKeys) === null);
    }
  }
}
