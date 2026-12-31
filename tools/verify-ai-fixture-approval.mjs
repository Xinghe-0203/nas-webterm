// Used only by integration clients talking to their own loopback mock.
// Never approve commands received from an arbitrary model or remote server.
export function requireFixture(base) {
  const url = new URL(base);
  if (url.protocol !== 'http:' || !['127.0.0.1', '[::1]'].includes(url.hostname)) {
    throw new Error('This test creates/deletes history; use a disposable loopback fixture.');
  }
}

export async function approveFixtureDiskCheck(base, event) {
  if (event.type !== 'command') return;
  requireFixture(base);
  if (event.command !== 'df -h' || event.needsApproval !== true || event.auto !== false ||
      typeof event.runId !== 'string' || !event.runId || !Number.isSafeInteger(event.step)) {
    throw new Error('Unexpected mock command or missing approval identity; not approving.');
  }
  const decide = (extra) => fetch(new URL('api/ai/agent/decide', base), {
    method: 'POST', redirect: 'error', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ runId: event.runId, step: event.step, ...extra }),
  });
  let confirmToken;
  if (event.danger || event.requiresSecondConfirmation) {
    const response = await decide({decision:'arm'});
    const grant = await response.json();
    if (!response.ok || grant?.ok !== true || typeof grant.data?.confirmToken !== 'string' ||
        !grant.data.confirmToken) throw new Error('Fixture confirmation unavailable');
    confirmToken = grant.data.confirmToken;
  }
  const res = await decide({decision:'run', confirmToken});
  if (!res.ok || !(await res.json()).ok) throw new Error('Fixture approval failed.');
}
