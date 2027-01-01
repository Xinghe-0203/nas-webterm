// Test-only: never auto-click a model-supplied command on an arbitrary site.
// Approve exactly the benign command from tools/mock-ai.mjs, on loopback.
export async function approveDiskFixture(cdp, waitFor, rootOnly = false) {
  const local = await cdp.eval("['127.0.0.1','[::1]','localhost'].includes(location.hostname)");
  if (!local) throw new Error('fixture approval only permitted on a loopback test site');
  const pending = await waitFor(cdp, "Boolean(document.querySelector('.ai-step[data-state=pending]'))", 12000);
  if (!pending) throw new Error('mock disk check did not wait for approval');
  // Only these two complete, read-only commands originate in our local fixture.
  // The screenshot variant queries / only, keeping unrelated mount names private.
  const expected = rootOnly === true ? 'df -h /' : 'df -h';
  const identify = `
    if (!['127.0.0.1','[::1]','localhost'].includes(location.hostname)) return false;
    const cards = document.querySelectorAll('.ai-step[data-state=pending]');
    if (cards.length !== 1) return false;
    const card = cards[0];
    if (card.querySelector('.ai-step-code')?.textContent !== ${JSON.stringify(expected)} ||
        card.querySelector('.ai-step-output')?.hidden !== true) return false;`;
  const result = await cdp.eval(`(() => {${identify}
    const button = card.querySelector('.ai-step-actions > button.primary');
    if (!button || button.disabled || button.textContent !== '确认执行') return false;
    button.click();
    return true;
  })()`);
  if (!result) throw new Error('unexpected fixture card, command, output, or approval control');
}
