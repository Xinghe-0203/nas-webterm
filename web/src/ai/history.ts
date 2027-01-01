import { apiFetch as fetch } from '../browser-proof';
/**
 * AI 聊天记录（服务端持久化）的类型与接口。
 *
 * 以前对话只存在浏览器内存里（`AgentRunner.turns`），刷新页面就没了。
 * 现在服务端把每一轮对话存到 `${TRIM_PKGVAR}/ai-history.json`，
 * 前端通过下面这几个接口列出来、打开、删除。
 */

import { withRequestTimeout } from '../requestTimeout';

/** 一轮里执行过的一条命令。 */
export interface HistoryCommand {
  command: string;
  purpose: string;
  output: string;
  exitCode: number | null;
  timedOut: boolean;
  danger: boolean;
  auto: boolean;
}

/** 一轮对话里按显示顺序排列的块。 */
export type HistoryBlock =
  | { type: 'text'; text: string }
  | { type: 'thinking'; text: string; seconds?: number; step?: number }
  | { type: 'command'; command: HistoryCommand };

/** 一轮对话：用户问 + 助手答 + 命令。 */
export interface HistoryTurn {
  user: string;
  assistant: string;
  blocks: HistoryBlock[];
  at: number;
}

/** 完整会话。 */
export interface Conversation {
  id: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  turns: HistoryTurn[];
}

/** 会话列表项（不含正文）。 */
export interface ConversationSummary {
  id: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  turns: number;
  preview: string;
}

/** The deadline covers response JSON too. Never replay a destructive request. */
function historyRequest(base: string, id = '', method: 'GET' | 'DELETE' = 'GET') {
  const path = `${base}api/ai/history${id ? '/' + encodeURIComponent(id) : ''}`;
  return withRequestTimeout(async signal => {
    const res = await fetch(path, { method, credentials: 'same-origin', signal });
    const json = await res.json().catch(() => null);
    return { res, json };
  }, 15_000);
}

/** 列表：最近更新的在前。 */
export async function listConversations(base: string): Promise<ConversationSummary[] | undefined> {
  try {
    const { res, json } = await historyRequest(base);
    if (res.ok && json?.ok && Array.isArray(json.data?.items)) return json.data.items;
  } catch { /* 保留已显示的列表，允许再次加载。 */ }
}

/** Only a confirmed missing conversation may clear the browser's saved id.
 * A proxy/login page, bad JSON or unavailable backend is not that confirmation. */
export async function getConversation(base: string, id: string): Promise<Conversation | null | undefined> {
  if (!id) return undefined;
  try {
    const { res, json } = await historyRequest(base, id);
    if (res.status === 404 && json?.ok === false) return null;
    if (res.ok && json?.ok && json.data?.id === id && Array.isArray(json.data.turns)) return json.data;
  } catch { /* 网络异常：不确定记录是否还在 */ }
}

async function removeHistory(base: string, id?: string): Promise<boolean> {
  try {
    const { res, json } = await historyRequest(base, id, 'DELETE');
    return res.ok && json?.ok === true;
  } catch { return false; }
}

export async function deleteConversation(base: string, id: string): Promise<boolean> {
  return !!id && removeHistory(base, id);
}

export async function clearConversations(base: string): Promise<boolean> {
  return removeHistory(base);
}

/** 会话时间的显示文案。 */
export function formatTime(ms: number): string {
  if (!ms) return '';
  const d = new Date(ms);
  const now = new Date();
  const sameDay =
    d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate();
  const pad = (n: number): string => String(n).padStart(2, '0');
  if (sameDay) return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  if (d.getFullYear() === now.getFullYear()) {
    return `${d.getMonth() + 1}/${d.getDate()} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }
  return `${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()}`;
}
