// The server sends a comment every 15 s, including while waiting for approval.
// A gateway may silently lose the TCP path without ever closing the fetch.
const STREAM_IDLE_MS = 60_000;

/** Bound inactivity, not total stream duration. One wakeup per minute at most
 * during an active stream; incoming tokens do not allocate a timer each. */
export async function withStreamDeadline<T>(
  owner: AbortSignal,
  read: (signal: AbortSignal, touch: () => void) => Promise<T>,
): Promise<T> {
  owner.throwIfAborted();
  const attempt = new AbortController();
  const abort = () => attempt.abort(owner.reason);
  owner.addEventListener('abort', abort, { once: true });
  let last = Date.now();
  const touch = () => { last = Date.now(); };
  const timeout = new Error('AI 事件流连续 60 秒没有响应或心跳');
  const check = () => {
    const remaining = STREAM_IDLE_MS - Math.max(0, Date.now() - last);
    if (remaining > 0) timer = window.setTimeout(check, remaining);
    else attempt.abort(timeout);
  };
  let timer = window.setTimeout(check, STREAM_IDLE_MS);
  try {
    return await read(attempt.signal, touch);
  } catch (err) {
    // Some browsers reject a cancelled reader with a generic AbortError.
    // A liveness deadline is retryable; an explicit user stop never is.
    if (attempt.signal.reason === timeout) throw timeout;
    throw err;
  } finally {
    window.clearTimeout(timer);
    owner.removeEventListener('abort', abort);
  }
}
