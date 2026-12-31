import './workspace-tools.css';

const actions = ['new', 'close', 'find'] as const;
export type ShortcutAction = typeof actions[number];
const defaults: Record<ShortcutAction, string> = { new: 'T', close: 'W', find: 'F' };
// Restrict choices to modified letters; do not steal Ctrl+C/V, IME keys or unmodified input.
const letters = ['', 'T', 'W', 'F', 'G', 'H', 'M', 'U', 'Y'];
interface Snippet { name: string; text: string }
interface Preferences { keys: Record<ShortcutAction, string>; snippets: Snippet[] }
export interface WorkspaceEntry { id: number; title: string; group: string; alias: string }
interface Hooks {
  entries(): WorkspaceEntry[];
  activeId(): number;
  identity(): string;
  organize(id: number, group: string, alias: string): void;
  select(id: number): void;
  split(id: number): void;
  unsplit(): void;
  isSplit(): boolean;
  stage(text: string): void;
  shortcutsChanged(): void;
}
const localKey = 'nas-webterm.workspace.v1:' + location.pathname.replace(/\/+$/, '');
const unsafe = /[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/;
export function safeLabel(s: unknown, max: number): string {
  return typeof s === 'string' && s.length <= max && !unsafe.test(s) ? s.trim() : '';
}
function readPrefs(): Preferences {
  const prefs: Preferences = { keys: { ...defaults }, snippets: [] };
  try {
    const raw = localStorage.getItem(localKey);
    if (!raw || raw.length > 100000) return prefs;
    const obj = JSON.parse(raw);
    if (Array.isArray(obj?.snippets)) {
      for (const item of obj.snippets.slice(0, 24)) {
        const name = safeLabel(item?.name, 40), text = safeLabel(item?.text, 1024);
        if (name && text && !prefs.snippets.some(s => s.name === name)) prefs.snippets.push({name, text});
      }
    }
    const keys = actions.map(a => obj?.keys?.[a]);
    if (keys.every(k => letters.includes(k)) && new Set(keys.filter(Boolean)).size === keys.filter(Boolean).length) {
      for (const a of actions) prefs.keys[a] = obj.keys[a];
    }
  } catch { /* Corrupt / disabled local storage must never block opening a terminal. */ }
  return prefs;
}

export class WorkspaceTools {
  private prefs = readPrefs();
  private dialog = document.querySelector<HTMLDialogElement>('#terminal-tools-dialog')!;
  private sessions = this.node<HTMLSelectElement>('ws-sessions');
  private group = this.node<HTMLInputElement>('ws-group');
  private alias = this.node<HTMLInputElement>('ws-alias');
  private snippets = this.node<HTMLSelectElement>('ws-snippets');
  private name = this.node<HTMLInputElement>('ws-name');
  private text = this.node<HTMLInputElement>('ws-text');
  private notice = this.node<HTMLElement>('ws-notice');
  private openedOn = '';

  constructor(private hooks: Hooks) {
    this.node('ws-close').onclick = () => this.dialog.close();
    this.sessions.onchange = () => this.selectEntry();
    this.node('ws-save-group').onclick = () => {
      const entry = this.entry(); if (!entry) return;
      const group = safeLabel(this.group.value, 40), alias = safeLabel(this.alias.value, 60);
      if ((!group && this.group.value.trim()) || (!alias && this.alias.value.trim())) { this.note('名称包含不支持的字符'); return; }
      hooks.organize(entry.id, group, alias);
      this.refreshEntries(entry.id); this.note('已更新本浏览器的会话分组和别名');
    };
    this.node('ws-select').onclick = () => {
      const entry = this.entry(); if (entry) { this.dialog.close(); hooks.select(entry.id); }
    };
    this.node('ws-split').onclick = () => {
      const entry = this.entry(); if (!entry || entry.id === hooks.activeId()) return;
      this.dialog.close(); hooks.split(entry.id);
    };
    this.node('ws-unsplit').onclick = () => { this.dialog.close(); hooks.unsplit(); };
    this.snippets.onchange = () => this.selectSnippet();
    this.node('ws-save').onclick = () => {
      const name = safeLabel(this.name.value, 40), text = safeLabel(this.text.value, 1024);
      if (!name || !text) { this.note('请填写名称和单行文本，不支持换行或控制字符。'); return; }
      const old = this.prefs.snippets.findIndex(s => s.name === name);
      if (old < 0 && this.prefs.snippets.length >= 24) { this.note('最多保存 24 条，请先移除不用的收藏。'); return; }
      if (old < 0) this.prefs.snippets.push({ name, text }); else this.prefs.snippets[old] = { name, text };
      this.refreshSnippets(name); this.save('已保存到本浏览器');
    };
    this.node('ws-remove').onclick = () => {
      const index = this.snippets.selectedIndex - 1;
      if (index < 0) return;
      this.prefs.snippets.splice(index, 1); this.refreshSnippets(); this.save('已移除收藏');
    };
    this.node('ws-stage').onclick = () => {
      const value = safeLabel(this.text.value, 1024);
      if (!value) { this.note('只可暂存不含控制字符的单行文本'); return; }
      // Never forward to a PTY here: clipboard draft is a second, explicit action.
      if (!this.openedOn || this.openedOn !== hooks.identity()) { this.note('原终端已变化或离线，请重新打开工作台。'); return; }
      this.dialog.close(); hooks.stage(value);
    };
    for (const action of actions) {
      const box = this.node<HTMLSelectElement>('ws-key-' + action);
      for (const k of letters) box.add(new Option(k ? 'Ctrl+Shift+' + k : '关闭', k));
      box.onchange = () => {
        const key = box.value;
        if (key && actions.some(a => a !== action && this.prefs.keys[a] === key)) {
          box.value = this.prefs.keys[action]; this.note('该组合已用于其他操作'); return;
        }
        this.prefs.keys[action] = key; this.save('已更新快捷键'); hooks.shortcutsChanged();
      };
    }
    this.node('ws-key-reset').onclick = () => {
      this.prefs.keys = { ...defaults }; this.refreshKeys(); this.save('已恢复默认快捷键'); hooks.shortcutsChanged();
    };
    this.dialog.addEventListener('close', () => {
      if (this.dialog.open) return;
      this.openedOn = ''; this.text.value = this.name.value = '';
    });
  }

  private node<T extends HTMLElement = HTMLElement>(id: string): T { return document.getElementById(id) as T; }
  private note(text: string): void { this.notice.textContent = text; }
  private save(message: string): void {
    try { localStorage.setItem(localKey, JSON.stringify(this.prefs)); this.note(message); }
    catch { this.note('浏览器存储不可用，修改仅对本页有效'); }
  }
  shortcut(action: ShortcutAction): string { return this.prefs.keys[action] ? 'Ctrl+Shift+' + this.prefs.keys[action] : ''; }
  action(e: KeyboardEvent): ShortcutAction | undefined {
    if (!e.ctrlKey || !e.shiftKey || e.metaKey || e.altKey || e.key.length !== 1) return;
    return actions.find(a => this.prefs.keys[a] === e.key.toUpperCase());
  }
  private entry(): WorkspaceEntry | undefined { return this.hooks.entries().find(s => String(s.id) === this.sessions.value); }
  private selectEntry(): void {
    const entry = this.entry();
    this.group.value = entry?.group ?? ''; this.alias.value = entry?.alias ?? '';
    this.node<HTMLButtonElement>('ws-select').disabled = !entry;
    this.node<HTMLButtonElement>('ws-split').disabled = !entry || entry.id === this.hooks.activeId();
    this.node<HTMLButtonElement>('ws-save-group').disabled = !entry;
  }
  private refreshEntries(id: number): void {
    this.sessions.replaceChildren();
    const groups = new Map<string, HTMLOptGroupElement>();
    for (const entry of this.hooks.entries().sort((a,b) => a.group.localeCompare(b.group) || a.id-b.id)) {
      let g = groups.get(entry.group);
      if (!g) { g = document.createElement('optgroup'); g.label = entry.group || '未分组'; groups.set(entry.group, g); this.sessions.append(g); }
      g.append(new Option((entry.id === this.hooks.activeId() ? '当前 · ' : '') + (entry.alias || entry.title), String(entry.id)));
    }
    this.sessions.value = String(id); this.selectEntry();
    this.node<HTMLButtonElement>('ws-unsplit').disabled = !this.hooks.isSplit();
  }
  private selectSnippet(): void {
    const s = this.prefs.snippets[this.snippets.selectedIndex - 1];
    this.name.value = s?.name ?? ''; this.text.value = s?.text ?? '';
    this.node<HTMLButtonElement>('ws-remove').disabled = !s;
  }
  private refreshSnippets(name = ''): void {
    this.snippets.replaceChildren(new Option('新收藏', ''));
    for (const s of this.prefs.snippets) this.snippets.add(new Option(s.name, s.name));
    this.snippets.value = name; this.selectSnippet();
  }
  private refreshKeys(): void { for (const a of actions) this.node<HTMLSelectElement>('ws-key-' + a).value = this.prefs.keys[a]; }
  open(): void {
    if (this.dialog.open) return;
    this.openedOn = this.hooks.identity();
    this.refreshEntries(this.hooks.activeId()); this.refreshSnippets(); this.refreshKeys();
    this.note(''); this.dialog.showModal();
    this.node<HTMLButtonElement>('ws-stage').disabled = !this.openedOn;
  }
}
