import type { TerminalSession } from './terminal';

/** No clipboard read on open. The snapshot only lives in the dialog until close. */
export class ClipboardPanel {
  private dialog = document.querySelector<HTMLDialogElement>('#clip-dialog')!;
  private source = document.querySelector<HTMLTextAreaElement>('#clip-source')!;
  private draft = document.querySelector<HTMLTextAreaElement>('#clip-draft')!;
  private label = document.querySelector<HTMLElement>('#clip-label')!;
  private note = document.querySelector<HTMLElement>('#clip-note')!;
  private send = document.querySelector<HTMLButtonElement>('#clip-send')!;
  private target: TerminalSession | null = null;
  private sid: string | null = null;
  private input: HTMLTextAreaElement | null = null;
  private generation = 0;

  constructor(private active: () => TerminalSession | null) {
    document.getElementById('clip-open')!.addEventListener('click', () => this.open());
    document.getElementById('clip-close')!.addEventListener('click', () => this.close());
    this.dialog.addEventListener('cancel', e => { e.preventDefault(); this.close(); });
    this.dialog.addEventListener('close', () => { if (!this.dialog.open) this.clear(); });
    document.getElementById('clip-copy')!.addEventListener('click', async () => {
      const gen = this.generation;
      const { selectionStart: start, selectionEnd: end, value } = this.source;
      const text = start === end ? value : value.slice(start, end);
      if (!text) { this.note.textContent = '当前没有可复制的文本'; return; }
      const ok = await copyText(text);
      if (!this.dialog.open || this.generation !== gen) return;
      this.note.textContent = ok ? '已复制' : '请在文本框里用浏览器菜单或系统长按菜单复制';
      if (!ok) {
        this.source.focus();
        this.source.setSelectionRange(start === end ? 0 : start, start === end ? value.length : end);
      }
    });
    this.draft.addEventListener('input', () => { this.send.disabled = !this.draft.value; });
    this.send.addEventListener('click', () => {
      const target = this.target;
      if (!target || !this.sid || target !== this.active() || target.sid !== this.sid ||
          target.textarea !== this.input || target.connState !== 'online' || target.isExited) {
        this.note.textContent = '目标会话已变化或离线，未发送'; return;
      }
      if (!this.draft.value) return;
      target.paste(this.draft.value);
      this.close();
      target.focus();
    });
  }

  private clear(): void {
    ++this.generation;
    this.source.value = this.draft.value = this.note.textContent = '';
    this.sid = this.target = this.input = null;
  }

  private close(): void {
    this.clear();
    this.dialog.close();
  }

  open(note = '', initialDraft = ''): void {
    const target = this.active();
    if (!target || this.dialog.open) return;
    ++this.generation;
    this.target = target;
    this.sid = target.sid;
    this.input = target.textarea;
    const selected = target.getSelection();
    this.source.value = selected || target.viewportText();
    this.label.textContent = selected ? '终端选区（可再次选取）' : '当前可见屏幕（可选取片段）';
    this.draft.value = initialDraft;
    this.send.disabled = !initialDraft;
    this.note.textContent = note;
    this.dialog.showModal();
    (initialDraft ? this.draft : this.source).focus();
  }
}

/** A user-initiated write only. Keep native selection usable on HTTP or in an iframe. */
export async function copyText(text: string): Promise<boolean> {
  if (!text) return false;
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch { /* policy or permission denied: try legacy native selection */ }
  const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const holder = document.createElement('textarea');
  try {
    holder.value = text;
    holder.readOnly = true;
    holder.style.cssText = 'position:fixed;inset:0 auto auto -9999px;opacity:0';
    // Body is inert while a modal dialog is open.
    (document.querySelector('dialog[open]') ?? document.body).appendChild(holder);
    holder.focus({ preventScroll: true });
    holder.select();
    return document.execCommand('copy');
  } catch {
    return false;
  } finally {
    holder.value = '';
    holder.remove();
    if (previous?.isConnected) previous.focus({ preventScroll: true });
  }
}
