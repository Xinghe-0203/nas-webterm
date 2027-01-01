// A single disclosure per user turn. The browser's native table/buttons provide
// keyboard and screen-reader semantics; no markdown parsing on token arrival.
type BindToggle = (button: HTMLButtonElement, target: HTMLElement) => unknown;
type Header = {head: HTMLButtonElement; label: HTMLElement; state: HTMLElement};
type Row = { text: Text; detail: HTMLTableRowElement; duration: HTMLTableCellElement;
  state: HTMLTableCellElement; active: boolean; seconds: number };

let nextId = 0;
const setText = (el: HTMLElement, text: string) => { if (el.textContent !== text) el.textContent = text; };

export class ThinkingTable {
  readonly card = document.createElement('article');
  private body = document.createElement('div');
  private rows = new Map<number, Row>();
  private tbody: HTMLTableSectionElement;
  private legacyKey = -1;

  constructor(parent: ParentNode, private heading: Header, private bind: BindToggle) {
    this.card.className = 'ai-think';
    const table = document.createElement('table');
    table.className = 'ai-think-grid';
    table.setAttribute('aria-label', '各轮思考记录');
    const titles = table.createTHead().insertRow();
    for (const name of ['轮次','耗时','状态']) {
      const column = document.createElement('th');
      column.scope = 'col'; column.textContent = name; titles.append(column);
    }
    this.tbody = table.createTBody();
    this.body.className = 'ai-think-body'; this.body.hidden = true;
    this.body.append(table);
    this.link(heading.head, this.body);
    this.card.append(heading.head, this.body); parent.append(this.card);
  }

  private link(button: HTMLButtonElement, target: HTMLElement): void {
    target.id = 'ai-thought-' + (++nextId);
    button.setAttribute('aria-controls', target.id);
    button.setAttribute('aria-expanded', 'false');
    this.bind(button, target);
  }

  // Archived blocks before step IDs existed are chronological records, NOT
  // necessarily consecutive model rounds. Do not invent missing step numbers.
  legacyKeyForBlock(): number { return this.legacyKey--; }

  append(key: number, delta: string): boolean {
    if (!delta) return false;
    let r = this.rows.get(key);
    if (!r) {
      if (!delta.trim()) return false;
      const row = this.tbody.insertRow();
      const label = document.createElement('th'); label.scope = 'row'; row.append(label);
      const button = document.createElement('button');
      button.type = 'button'; button.className = 'ai-think-row';
      button.textContent = key < 0 ? '记录 ' + (-key) : '第 ' + (key + 1) + ' 轮';
      label.append(button);
      const duration = row.insertCell(), state = row.insertCell();
      const detail = this.tbody.insertRow(); detail.className = 'ai-think-detail'; detail.hidden = true;
      const cell = detail.insertCell(); cell.colSpan = 3; const display = document.createElement('div');
      display.className = 'ai-think-text'; const text = document.createTextNode('');
      display.append(text); cell.append(display);
      this.link(button, detail);
      // Touching the other columns is also a row toggle; preserve the native
      // button as the only tab stop and don't interfere with text selection.
      row.addEventListener('click', e => {
        if (!button.contains(e.target as Node) && !window.getSelection()?.toString()) button.click();
      });
      duration.textContent = '—'; state.textContent = '进行中';
      r = {text,detail,duration,state,active:true,seconds:0}; this.rows.set(key,r);
      this.summary();
    }
    r.text.appendData(delta);
    return !this.body.hidden && !r.detail.hidden;
  }

  end(key: number, seconds = 0): void {
    const r = this.rows.get(key);
    if (!r) return;
    r.active = false;
    r.seconds = Number.isFinite(seconds) && seconds > 0 ? seconds : 0;
    setText(r.duration, r.seconds ? r.seconds + ' 秒' : '—'); setText(r.state, '已结束');
    this.summary();
  }
  finishActive(): void { for (const [k,r] of this.rows) if (r.active) this.end(k); }

  private summary(): void {
    let active = false, total = 0, known = true;
    for (const row of this.rows.values()) {
      active ||= row.active; total += row.seconds; known &&= row.seconds > 0;
    }
    const legacy = this.legacyKey < -1;
    setText(this.heading.label, '思考过程 · ' + this.rows.size + (legacy ? ' 条记录' : ' 轮'));
    this.card.dataset.state = active ? 'running' : 'done';
    setText(this.heading.state, active ? '进行中' : known ? total + ' 秒 · 已结束' : '已结束');
  }
}
