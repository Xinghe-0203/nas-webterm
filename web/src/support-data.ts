// Support files are deliberately allowlisted, never dumps of localStorage,
// session objects or arbitrary application logs (all three can contain secrets).
export const THEME = 'nas-webterm.theme';
export const FONT = 'nas-webterm.fontSize';
const format = 'nas-webterm.display-preferences';
export type Preferences = { theme?: 'dark' | 'light'; fontSize?: number };
export const MAX_FILE = 4096;

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}
function knownKeys(value: Record<string, unknown>, names: string[]): boolean {
  return Object.keys(value).every(key => names.includes(key));
}
export function readPreferences(store: Pick<Storage, 'getItem'>): Preferences {
  const theme = store.getItem(THEME);
  const fontSize = Number(store.getItem(FONT));
  return { ...(theme === 'dark' || theme === 'light' ? { theme } : {}),
    ...(Number.isInteger(fontSize) && fontSize >= 9 && fontSize <= 28 ? { fontSize } : {}) };
}
export function displayBackup(prefs: Preferences) {
  return { format, schema: 1, preferences: prefs };
}
export function parseBackup(text: string): Preferences {
  const invalid = () => new Error('格式不受支持：仅接受本程序导出的主题和字号。');
  if (text.length > MAX_FILE) throw invalid();
  const val: unknown = JSON.parse(text);
  if (!record(val) || !knownKeys(val, ['format', 'schema', 'preferences']) ||
      val.format !== format || val.schema !== 1 || !record(val.preferences)) throw invalid();
  const p = val.preferences;
  if (!knownKeys(p, ['theme', 'fontSize']) ||
      ('theme' in p && p.theme !== 'dark' && p.theme !== 'light') ||
      ('fontSize' in p && (typeof p.fontSize !== 'number' || !Number.isInteger(p.fontSize) ||
        p.fontSize < 9 || p.fontSize > 28))) throw invalid();
  return { ...(p.theme === 'light' || p.theme === 'dark' ? { theme: p.theme } : {}),
    ...(typeof p.fontSize === 'number' ? { fontSize: p.fontSize } : {}) };
}
// Only keys present in the preview are changed. No restart, network request or
// command dispatch. Roll back the first write if the second reaches quota.
export function restorePreferences(store: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>, prefs: Preferences) {
  const entries: [string, string][] = [];
  if (prefs.theme !== undefined) entries.push([THEME, prefs.theme]);
  if (prefs.fontSize !== undefined) entries.push([FONT, String(prefs.fontSize)]);
  const originals = entries.map(([key]) => store.getItem(key));
  let writes = 0;
  try { for (const [key, val] of entries) { store.setItem(key, val); writes++; } }
  catch (error) {
    while (writes > 0) {
      const i = --writes, prior = originals[i];
      if (prior === null) store.removeItem(entries[i][0]); else store.setItem(entries[i][0], prior);
    }
    throw error;
  }
}

export type EventKind = 'opened' | 'online' | 'offline' | 'foreground' | 'background' | 'checked' | 'check_failed';
export function safeHealth(value: unknown) {
  if (!record(value) || value.ok !== true || !record(value.data)) return null;
  const data = value.data;
  const count = (key: string) => typeof data[key] === 'number' &&
    Number.isSafeInteger(data[key]) && data[key] >= 0 ? data[key] : null;
  // Do not re-export arbitrary version strings, usernames, paths, pids,
  // connection IDs, titles, agent content or new fields added by the server.
  const version = typeof data.version === 'string' && /^\d{1,4}\.\d{1,4}\.\d{1,4}$/.test(data.version) ? data.version : null;
  return {version, uptimeSeconds: count('uptime'), sessions: count('sessions'), clients: count('clients'),
    replayBytes: count('replayBytes'), serverRssKiB: count('rssKb')};
}
