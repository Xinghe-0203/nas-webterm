"""First-list recovery and keyboard routing in a real Chromium tab and disposable PTYs."""
from pathlib import Path
from urllib.request import urlopen
import json

DEFAULT = 'DEFAULT_STARTUP_PROBE'


def check_intent(browser, base: str, home: Path, eventually):
    ctx = browser.new_context()
    page = ctx.new_page()
    results = []
    def check(condition, name):
        results.append((bool(condition), name))
    def live():
        with urlopen(base + 'api/sessions', timeout=2) as r:
            return {t['id']: t for t in json.load(r)['data'] if t['alive']}
    def wait_js(expr, arg=None, timeout=10):
        # Poll CDP evaluations without weakening the application CSP for waitForFunction.
        eventually(lambda: page.evaluate(expr, arg), expr, timeout)
    def ready():
        wait_js("window.__webterm__?.activeSession()?.connState === 'online'")
        return page.evaluate("window.__webterm__.activeSid")
    def faulty_start(url, *, reload=False):
        # Fail exactly one list GET, hold the next until the test samples the UI.
        # Use the real backend response after that; don't fake PTYs or WebSockets.
        seen = []
        def hold(route):
            if len(seen) == 0:
                seen.append(None)
                route.fulfill(status=503, body='temporarily unavailable')
            elif len(seen) == 1:
                seen.append(route)
            else:
                route.continue_()
        page.route('**/api/sessions', hold)
        if reload:
            page.reload()
        else:
            page.goto(url)
        def has_retry():
            page.wait_for_timeout(20)
            return len(seen) == 2
        eventually(has_retry, 'failed first list was retried')
        assert page.locator('.tab').count() == 0, 'failed response must not create placeholder PTYs'
        seen[1].fulfill(response=seen[1].fetch())
        page.unroute('**/api/sessions', hold)

    try:
        faulty_start(base)
        # Collect a definite 2.5s poll on old and new clients. Do not wait forever
        # in the broken baseline, so the other independent failures can be seen.
        try:
            wait_js("window.__webterm__?.activeSession()?.connState === 'online'", timeout=3.5)
        except AssertionError:
            check(False, 'first successful empty list opens one default shell')
            page.locator('#empty-new').click()
        else:
            check(True, 'first successful empty list opens one default shell')
        a = ready()
        assert set(live()) == {a}
        file_a = home / ('keys-' + str(live()[a]['pid']))
        marker = DEFAULT.encode() + b'\n'
        eventually(lambda: file_a.exists() and file_a.read_bytes() == marker, 'default startup command reached first PTY')

        page.locator('#newtab-menu').click()
        page.locator('#menu button').filter(has_text='空白 Shell').click()
        wait_js("a => window.__webterm__.activeSid && window.__webterm__.activeSid !== a", arg=a)
        b = ready()
        assert set(live()) == {a, b}
        file_b = home / ('keys-' + str(live()[b]['pid']))
        eventually(file_b.exists, 'blank-shell process is running')
        page.keyboard.type('m')
        eventually(lambda: b'm' in file_b.read_bytes(), 'blank shell accepts keyboard input')

        # A held Alt/Shift/Left is a UI tab switch, not an ANSI navigation key
        # for whichever program is still running in the terminal being left.
        page.keyboard.press('Alt+Shift+ArrowLeft')
        assert page.evaluate('window.__webterm__.activeSid') == a
        page.keyboard.type('x')
        eventually(lambda: file_a.read_bytes().endswith(b'x'), 'selected shell accepts ordinary input')
        page.locator('.tab').nth(1).click()
        page.keyboard.type('y')
        eventually(lambda: b'y' in file_b.read_bytes(), 'original shell accepts ordinary input again')

        # Simulate one damaged old storage row without sacrificing the valid rows.
        # Preserve the page hash for B while the stored first tab is A.
        page.evaluate("""([a,b]) => {
          window.__webterm__.flushPersist();
          localStorage.setItem('nas-webterm.tabs.v1', JSON.stringify([
            null, {sid:a, cmd:null, title:'Saved A'}, {sid:b, cmd:'', title:'Saved B'}
          ]));
        }""", [a, b])
        faulty_start(base, reload=True)
        wait_js('window.__webterm__?.tabCount === 2')
        current = ready()
        check(current == b and page.locator('.tab .title').all_text_contents() == ['Saved A', 'Saved B'],
              'recovered startup preserves active deep link, stored order and names despite one damaged entry')
        assert set(live()) == {a, b}
        observed = file_b.read_bytes()
        check(marker not in observed, 'explicit blank shell does not run the configured startup command')
        check(observed.replace(marker, b'') == b'my', 'tab-switch shortcut never reaches the previous PTY')
        check(file_a.read_bytes() == marker + b'x', 'restore does not replay the default startup command')
        # Physical repeat remains repeat=true after switching focus to the survivor.
        keyboard = page.keyboard
        keyboard.down('Alt'); keyboard.down('Shift'); keyboard.down('w')
        wait_js('window.__webterm__.tabCount === 1')
        survivor = ready()
        keyboard.down('w'); keyboard.up('w'); keyboard.up('Shift'); keyboard.up('Alt')
        check(page.locator('.tab').count() == 1 and survivor in live(), 'holding close shortcut cannot close the next PTY')
        if page.locator('.tab .close').count():
            page.locator('.tab .close').click()
        eventually(lambda: not live(), 'all explicitly closed PTYs released')
        faulty_start(base, reload=True)
        page.wait_for_timeout(150)
        check(page.locator('.tab').count() == 0 and not live(), 'explicitly closed workspace stays blank after failed startup list')
    finally:
        ctx.close()
    for ok, name in results:
        print(('PASS: ' if ok else 'FAIL: ') + name, flush=True)
    assert all(ok for ok, _ in results), [name for ok, name in results if not ok]
