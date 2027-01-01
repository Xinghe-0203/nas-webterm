type Color = 'light' | 'dark';
type Preference = Color | 'system';
const THEME_KEY = 'nas-webterm.theme';
const preferenceOf = (v: string | null): Preference => v === 'dark' || v === 'light' ? v : 'system';

/** The host desktop selects a system palette; an explicit local choice always wins. */
export class TerminalAppearance {
  private preference: Preference = 'system';
  private host: Color | null = null;
  private media = window.matchMedia('(prefers-color-scheme: dark)');
  private select = document.querySelector<HTMLSelectElement>('#theme-preference');
  private toggle = document.getElementById('theme-toggle');

  constructor(private readonly onChange: (color: Color) => void) {}

  bind(): void {
    try { this.preference = preferenceOf(localStorage.getItem(THEME_KEY)); } catch { /* private mode */ }
    this.render();
    this.media.addEventListener('change', () => this.render());
    this.select?.addEventListener('change', () => this.choose(preferenceOf(this.select!.value)));
    this.toggle?.addEventListener('click', () => {
      this.choose(document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark');
    });
    window.addEventListener('storage', e => {
      if (e.key === THEME_KEY || e.key === null) {
        try { this.preference = preferenceOf(localStorage.getItem(THEME_KEY)); } catch { return; }
        this.render();
      }
    });
  }

  setHostTheme(color: Color): void { this.host = color; this.render(); }

  private choose(choice: Preference): void {
    this.preference = choice;
    try {
      if (choice === 'system') localStorage.removeItem(THEME_KEY);
      else localStorage.setItem(THEME_KEY, choice);
    } catch { /* the choice still works for this window */ }
    this.render();
  }

  private render(): void {
    const theme = this.preference === 'system' ? this.host ?? (this.media.matches ? 'dark' : 'light') : this.preference;
    const html = document.documentElement;
    if (html.dataset.theme !== theme) { html.dataset.theme = theme; this.onChange(theme); }
    if (this.select) this.select.value = this.preference;
    if (this.toggle) {
      const text = theme === 'dark' ? '切换至浅色' : '切换至深色';
      this.toggle.title = text + '（可在会话详情恢复跟随系统）';
      this.toggle.setAttribute('aria-label', text);
    }
  }
}
