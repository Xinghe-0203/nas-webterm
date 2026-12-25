/**
 * Display-only filter. Native tool calls/approval belong to the server. Never
 * turn model text (including a DeepSeek DSML envelope) into an executable card.
 */
const XML_NAMES = ['execute_command', 'tool_use', 'tool_call', 'function_call', 'remember'];
const DSML_NAMES = ['calls', 'function_calls', 'tool_calls', 'invoke', 'parameter'];
const DSML_PREFIX = /^\s*[|｜]\s*dsml\s*[|｜]\s*/i;
const DSML_PART = /^\s*(?:[|｜]\s*(?:d(?:s(?:m(?:l\s*)?)?)?)?)?$/i;
type Head = { kind: 'partial' | 'no' } | { kind: 'tag'; name: string; close: boolean; end: number };

// Read a candidate at '<'. Only retain the undecided *head* across network
// chunks; never retain/re-scan an entire tool argument or command body.
function head(input: string): Head {
  const close = input.startsWith('</');
  const content = input.slice(close ? 2 : 1);
  const decorated = DSML_PREFIX.exec(content);
  if (!decorated && DSML_PART.test(content)) return { kind: 'partial' };
  const body = decorated ? content.slice(decorated[0].length) : content;
  if (!body) return { kind: 'partial' };
  const names = decorated ? DSML_NAMES : XML_NAMES;
  const match = /^[a-zA-Z_0-9]+/.exec(body);
  if (!match) return { kind: 'no' };
  const name = match[0].toLowerCase();
  const tail = body.slice(name.length);
  if (!tail) return { kind: names.some(n => n.startsWith(name)) ? 'partial' : 'no' };
  if (!names.includes(name) || !/^[\s>]/.test(tail)) return { kind: 'no' };
  const key = (decorated ? 'dsml:' : '') + name;
  const prefix = input.length - tail.length;
  if (!close) return { kind: 'tag', name: key, close, end: prefix + 1 };
  const end = /^\s*>/.exec(tail);
  if (end) return { kind: 'tag', name: key, close, end: prefix + end[0].length };
  return { kind: /^\s*$/.test(tail) ? 'partial' : 'no' };
}

export class ToolFilter {
  private pending = '';
  private hidden = '';
  /** Caller can explain a compatibility problem if no server command followed. */
  sawToolMarkup = false;

  push(delta: string): string {
    if (!delta) return '';
    const buf = this.pending + delta;
    this.pending = '';
    let out = '';
    let i = 0;
    while (i < buf.length) {
      const at = buf.indexOf('<', i);
      if (!this.hidden) out += buf.slice(i, at < 0 ? buf.length : at);
      if (at < 0) break;
      const rest = buf.slice(at);
      const token = head(rest);
      if (token.kind === 'partial' && rest.length <= 256) {
        this.pending = rest;
        break;
      }
      if (token.kind !== 'tag') {
        if (!this.hidden) out += '<';
        i = at + 1;
        continue;
      }
      if (token.close && this.hidden === token.name) this.hidden = '';
      else if (!token.close && !this.hidden) {
        this.hidden = token.name;
        if (token.name !== 'remember') this.sawToolMarkup = true;
      }
      i = at + token.end;
    }
    return out;
  }

  finish(): string {
    // A lone '<' or '< ' is ordinary prose, not an incomplete tool request.
    const tail = !this.hidden && /^<\s*$/.test(this.pending) ? this.pending : '';
    this.pending = '';
    this.hidden = '';
    return tail;
  }
}

export function stripProtocolTags(text: string): string {
  const filter = new ToolFilter();
  return filter.push(text) + filter.finish();
}
