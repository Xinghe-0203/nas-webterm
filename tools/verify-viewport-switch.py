#!/usr/bin/env python3
"""Production UI and real winsize/keyboard/PTY on a resizing desktop-shell iframe.

WT_BIN, WT_UI and CHROME_BIN have the same meaning as in verify-mobile-keys.py.
The iframe is a test host, not the native fnOS app. One IME/desktop transition
injects only VisualViewport measurements/events that headless Chromium cannot
expose by itself. A second phase uses unmodified browser viewport measurements.
WT_TEST_WEBGL=1 requires real WebGL2 via Chromium software rendering and checks
that the terminal drops a lost context by the next JS task, without timing races.
"""
import os
import runpy
import shutil
import time
from pathlib import Path

from playwright.sync_api import sync_playwright

mobile = runpy.run_path(str(Path(__file__).with_name('verify-mobile-keys.py')))
fixture, eventually = mobile['fixture'], mobile['eventually']
SHELL = """#!/usr/bin/python3
import os, tty
from pathlib import Path
tty.setraw(0)
os.write(1, b'VIEWPORT READY\\r\\n' + b''.join(b'line-%04d\\r\\n' % n for n in range(200)))
while True:
    if not os.read(0, 1): break
    cols, rows = os.get_terminal_size(0)
    Path('winsize.tmp').write_text(f'{os.getpid()}:{cols}:{rows}')
    Path('winsize.tmp').replace('winsize')
    os.write(1, b'VIEWPORT_ACK\\r\\n')
"""
GEOMETRY = """() => {
  const app = document.getElementById('app'), s = window.__webterm__.activeSession(), t = s.term;
  const g = e => Math.round(e.getBoundingClientRect().height);
  return {h: g(app), layout: document.documentElement.clientHeight, w: app.clientWidth, c: t.cols, r: t.rows,
    inset: app.style.getPropertyValue('--touch-viewport-height'), sid: s.sid, top: t.buffer.active.viewportY,
    end: t.buffer.active.baseY, first: t.buffer.active.getLine(0)?.translateToString(true)};
}"""


def check(home, base, browser):
    ctx = browser.new_context(viewport={'width': 390, 'height': 800}, has_touch=True, is_mobile=True)
    harness = base + 'viewport-test.html'
    ctx.route(harness, lambda r: r.fulfill(content_type='text/html', body=
        '<!doctype html><meta name="viewport" content="width=device-width, initial-scale=1">'
        '<style>*{margin:0;border:0}iframe{display:block;width:100vw;height:100dvh}</style>'
        f'<iframe src="{base}" name="naswindow"></iframe>'))
    page = ctx.new_page()
    errors = []
    page.on('pageerror', lambda err: errors.append(str(err)))
    page.goto(harness)
    frame = page.frame(name='naswindow')
    eventually(lambda: frame.evaluate("window.__webterm__?.activeBufferText().includes('line-0199')"),
               'initial real PTY output')
    initial = frame.evaluate(GEOMETRY)
    def wait_h(height):
        eventually(lambda: abs(frame.evaluate(GEOMETRY)['h'] - height) < 2,
                   f'expected app height {height}: {frame.evaluate(GEOMETRY)}', 5)
    def ack():
        f = home / 'winsize'
        def matches():
            f.unlink(missing_ok=True)
            frame.locator('.pane.active textarea').press('x')
            eventually(f.exists, 'input reached PTY')
            _, c, r = map(int, f.read_text().split(':'))
            g = frame.evaluate(GEOMETRY)
            assert g['sid'] == initial['sid'], 'resize replaced active session'
            return (c, r) == (g['c'], g['r'])
        eventually(matches, 'kernel winsize never converged with rendered cells')
        return int(f.read_text().split(':')[0])
    old_pid = ack()
    # Trigger a keyboard-only visible-height change; layout height stays 800.
    frame.evaluate("""() => {
      const vv = visualViewport;
      Object.defineProperty(vv,'height',{configurable:true,get:()=>316});
      vv.dispatchEvent(new Event('resize'));
    }""")
    wait_h(316)
    # fnOS shell enlarges its embedded window while the child reports a scaled
    # visual viewport. Old code left the 316px cap applied indefinitely.
    frame.evaluate("""() => {
      Object.defineProperty(visualViewport,'scale',{configurable:true,get:()=>0.65});
      visualViewport.dispatchEvent(new Event('resize'));
    }""")
    page.locator('iframe').evaluate("e=>{e.style.width='980px';e.style.height='920px'}")
    wait_h(920)
    wide = frame.evaluate(GEOMETRY)
    assert wide['c'] > initial['c'] and wide['r'] > initial['r'] and not wide['inset'], wide
    assert ack() == old_pid
    # Restore genuine VisualViewport. Ordinary frame resizes/refits and hide/show
    # must work even when the soft keyboard is never involved.
    frame.evaluate("""() => {
      delete visualViewport.height;delete visualViewport.scale;
      visualViewport.dispatchEvent(new Event('resize'));
      window.__webterm__.activeSession().term.scrollToTop();
    }""")
    for width, height in [(398, 680), (1024, 800), (390, 720)]:
        page.locator('iframe').evaluate("(e,[w,h])=>{e.style.width=w+'px';e.style.height=h+'px'}", [width, height])
        wait_h(height)
        eventually(lambda: frame.evaluate(GEOMETRY)['w'] == width, 'iframe follows width')
        g = frame.evaluate(GEOMETRY)
        assert g['sid'] == initial['sid'] and g['top'] < g['end'] and g['first'] == initial['first'], g
    page.locator('iframe').evaluate("e=>e.style.display='none'")
    page.wait_for_timeout(80)
    page.locator('iframe').evaluate("e=>e.style.display='block'")
    wait_h(720)
    assert ack() == old_pid
    page.reload()
    frame = page.frame(name='naswindow')
    eventually(lambda: frame.evaluate("window.__webterm__?.activeSession()?.connState === 'online'"), 'restored same PTY')
    assert ack() == old_pid
    # A real renderer can be reset while the shell switches display mode.
    # Only inject a loss for xterm's actual, already-created WebGL context.
    if os.environ.get('WT_TEST_WEBGL') == '1':
        eventually(lambda: frame.locator('.pane.active .xterm-screen > canvas').count() > 0, 'xterm WebGL mount')
    lost_at = time.monotonic()
    gl = frame.evaluate("""() => {
      const cv=[...document.querySelectorAll('.pane.active .xterm-screen > canvas')]
        .find(canvas=>canvas.getContext('webgl2'));
      if (!cv) return false;
      const ctx=cv.getContext('webgl2'), ext=ctx?.getExtension('WEBGL_lose_context');
      if (!ext) return false;
      cv.addEventListener('webglcontextlost', () => setTimeout(() => {
        window.viewportTestNextTaskDom = !!document.querySelector('.pane.active .xterm-rows:not(canvas)');
      }, 0), {once:true});
      ext.loseContext(); return true;
    }""")
    if gl:
        eventually(lambda: frame.locator('.pane.active .xterm-rows:not(canvas)').count() > 0,
                   'DOM rows restored after real xterm WebGL context loss')
        elapsed = time.monotonic() - lost_at
        eventually(lambda: frame.evaluate("window.viewportTestNextTaskDom !== undefined"), 'loss callback delivered')
        assert frame.evaluate('window.viewportTestNextTaskDom'), 'mobile renderer still blank on task following loss event'
        assert ack() == old_pid
        print(f'PASS actual WebGL loss -> DOM rows ({elapsed:.2f}s) + same live PTY')
    else:
        assert os.environ.get('WT_TEST_WEBGL') != '1', 'WebGL required but xterm could not obtain a context'
        print('INFO xterm WebGL unavailable in this browser; DOM renderer exercised')
    assert not errors, errors
    print(f"PASS mobile {initial['c']}x{initial['r']} -> IME 316px -> desktop {wide['w']}x{wide['h']} "
          f"({wide['c']}x{wide['r']} cells); viewport matched resized iframe, scrollback retained, "
          'same live PTY accepted input with matching kernel winsize after hide/show and host reload')
    # Without mocked screen geometry, applying browser-level pinch/zoom does not
    # collapse or tear down the app. This is separate from the embedded-shell case.
    page.goto(base)
    eventually(lambda: page.evaluate("window.__webterm__?.activeSession()?.connState === 'online'"), 'top-level PTY ready')
    sid = page.evaluate(GEOMETRY)['sid']
    cdp = ctx.new_cdp_session(page)
    for scale in [1.5, 1]:
        cdp.send('Emulation.setPageScaleFactor', {'pageScaleFactor': scale})
        eventually(lambda: abs(page.evaluate('visualViewport.scale') - scale) < .01, 'actual page scale applied')
        g = page.evaluate(GEOMETRY)
        assert g['sid'] == sid and not g['inset'] and abs(g['h'] - g['layout']) < 2, g
    print('PASS real Chromium page scale 1 -> 1.5 -> 1 preserves layout and session')
    ctx.close()


if __name__ == '__main__':
    with fixture(shell_text=SHELL) as (home, _, base), sync_playwright() as p:
        flags = ['--disable-dev-shm-usage', '--no-sandbox']
        if os.environ.get('WT_TEST_WEBGL') == '1':
            flags += ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader']
        b = p.chromium.launch(executable_path=os.environ.get('CHROME_BIN') or shutil.which('chromium'),
                              args=flags)
        try:
            check(home, base, b)
        finally:
            b.close()
