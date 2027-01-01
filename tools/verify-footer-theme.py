#!/usr/bin/env python3
"""Regression: actual production UI + loopback PTY, optional SCREEN_DIR screenshots.
Run once per built edition, like verify-mobile-keys.py (WT_BIN/WT_UI/CHROME_BIN).
"""
import os
import runpy
import shutil
import tempfile
from contextlib import ExitStack
from pathlib import Path
from playwright.sync_api import expect, sync_playwright

helpers = runpy.run_path(str(Path(__file__).with_name('verify-mobile-keys.py')))


def check_layout(page, width):
    result = page.evaluate("""() => {
      const r=q=>document.querySelector(q).getBoundingClientRect();
      const cwd = document.querySelector('#stat-cwd'), details = document.querySelector('#detail-cwd');
      const f=r('.statusbar'), keys=r('#touch-keys-toggle'), path=r('#stat-cwd'), conn=r('#conn');
      const screen=r('.pane.active .xterm-screen'), ai=document.querySelector('#ai-launcher');
      const last=ai?.getBoundingClientRect() ?? keys;
      return {ordered:conn.right<=path.left && path.right<=keys.left && last.right<=f.right,
        clipped:screen.bottom>f.top+1, bodyOverflow:document.documentElement.scrollWidth>innerWidth,
        readable:cwd.title===cwd.textContent && details.textContent===cwd.textContent,
        path:cwd.textContent, ellipsis:getComputedStyle(cwd).textOverflow==='ellipsis' && cwd.scrollWidth>cwd.clientWidth,
        keyWidth:keys.width, right:last.right};
    }""")
    assert result['ordered'] and not result['clipped'] and not result['bodyOverflow'] and result['readable'], result
    if width <= 390:
        assert result['ellipsis'], result
        expect(page.locator('.details-compact-label')).to_be_visible()
        expect(page.locator('#stat-shell')).to_be_hidden()
    else:
        expect(page.locator('#stat-size')).to_be_visible()
    assert result['keyWidth'] >= 24


def main():
    screenshot_dir = os.environ.get('SCREEN_DIR')
    # A real long cwd (not a DOM replacement) must remain inspectable on small screens.
    with ExitStack() as stack:
        root = Path(stack.enter_context(tempfile.TemporaryDirectory()))
        long_root = root / ('terminal-session-' * 5)
        long_root.mkdir()
        old = tempfile.tempdir; tempfile.tempdir = str(long_root)
        stack.callback(setattr, tempfile, 'tempdir', old)
        _, _, base = stack.enter_context(helpers['fixture']())
        p = stack.enter_context(sync_playwright())
        browser = p.chromium.launch(executable_path=os.environ.get('CHROME_BIN') or shutil.which('chromium'),
                                     args=['--no-sandbox', '--disable-dev-shm-usage'])
        stack.callback(browser.close)
        for name, width, height, touch in [('phone', 320, 720, True), ('narrow-desktop', 390, 740, False),
                                           ('desktop', 1152, 800, False), ('wide-touch', 980, 700, True)]:
            context = browser.new_context(viewport={'width': width, 'height': height}, has_touch=touch,
                                          is_mobile=touch, color_scheme='light', reduced_motion='reduce')
            page = context.new_page()
            page.goto(base)
            helpers['eventually'](lambda:page.evaluate("window.__webterm__?.activeSession()?.connState==='online'"), 'connected PTY')
            expect(page.locator('html')).to_have_attribute('data-theme','light')
            expect(page.locator('#touch-keys')).to_be_hidden()
            check_layout(page, width)
            if screenshot_dir and name in ('phone', 'desktop'):
                d=Path(screenshot_dir); d.mkdir(exist_ok=True,parents=True)
                page.screenshot(path=str(d / (name+'-light.png')))
            page.emulate_media(color_scheme='dark')
            expect(page.locator('html')).to_have_attribute('data-theme','dark')
            page.locator('.session-toggle').focus(); page.keyboard.press('Enter')
            expect(page.locator('#session-details')).to_be_visible()
            for selector, source in [('detail-size','stat-size'), ('detail-shell','stat-shell'), ('detail-cwd','stat-cwd')]:
                assert page.locator('#'+selector).inner_text() == page.locator('#'+source).text_content()
            if screenshot_dir and name in ('phone', 'desktop'):
                page.screenshot(path=str(d / (name+'-dark-details.png')))
            page.locator('#theme-preference').select_option('light')
            expect(page.locator('html')).to_have_attribute('data-theme','light')
            # fnOS parent requests dark, but must not override saved choice.
            page.evaluate("""() => new Promise(r => {
              window.addEventListener('message', () => r(true), {once:true});
              window.postMessage({type:'themeChange',theme:'dark'},location.origin);
            })""")
            expect(page.locator('html')).to_have_attribute('data-theme','light')
            page.reload()
            expect(page.locator('html')).to_have_attribute('data-theme','light')
            page.locator('.session-toggle').click()
            expect(page.locator('#theme-preference')).to_have_value('light')
            page.locator('#theme-preference').select_option('system')
            expect(page.locator('html')).to_have_attribute('data-theme','dark')
            page.locator('#details-help').click()
            expect(page.locator('#help-dialog')).to_be_visible()
            page.keyboard.press('Escape')
            page.locator('#touch-keys-toggle').click()
            expect(page.locator('#touch-keys')).to_be_visible()
            helpers['eventually'](lambda:page.evaluate("""() => document.querySelector('.pane.active .xterm-screen')
              .getBoundingClientRect().bottom <= document.querySelector('#touch-keys').getBoundingClientRect().top+1"""), 'last row above keys')
            page.locator('#touch-keys-toggle').click()
            expect(page.locator('#touch-keys')).to_be_hidden()
            if page.locator('#ai-launcher').count():
                page.locator('#ai-launcher').click()
                expect(page.locator('#ai-dock')).to_be_visible()
            print('PASS', name, 'real PTY; ordered controls, long path, last row, details/help, day/night & manual preference')
            context.close()


if __name__=='__main__':
    main()
