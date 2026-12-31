"""Real browser -> terminal workspace -> disposable raw PTYs. No command is executed by the fixture."""
from pathlib import Path

WORKSPACE_SHELL = """#!/usr/bin/python3
import os, tty
from pathlib import Path
tty.setraw(0)
with Path('keys-' + str(os.getpid())).open('wb', buffering=0) as sink:
    os.write(1, ('BEACON beacon BEACONwide\\r\\n' + 'line\\r\\n' * 1800 + 'WORKSPACE READY\\r\\n').encode())
    while True:
        data = os.read(0, 1024)
        if not data: break
        sink.write(data)
"""


def check_workspace(browser, base, home: Path, eventually):
    ctx = browser.new_context(viewport={"width": 1050, "height": 700})
    page = ctx.new_page()
    clicks = lambda selector: page.locator(selector).click()

    def until(js, message):
        eventually(lambda: page.evaluate(js), message)

    def workspace():
        clicks('#newtab-menu')
        page.get_by_role('button', name='终端工作台', exact=False).click()
        assert page.locator('#terminal-tools-dialog').is_visible()

    def ready():
        until("window.__webterm__?.activeSession()?.connState==='online' && window.__webterm__.activeBufferText().includes('WORKSPACE READY')", 'attached and read real output')
        return page.evaluate("window.__webterm__.activeSid")

    def keyfile(sid):
        pid = page.evaluate("async sid => (await (await fetch('api/sessions')).json()).data.find(s => s.id===sid).pid", sid)
        return home / ('keys-' + str(pid))

    page.goto(base)
    a = ready()
    # Query resides 1800 lines above the current viewport.
    clicks('#search-toggle'); page.locator('#search-input').fill('beacon')
    until("document.querySelector('#search-result').textContent.endsWith('/3')", 'three scrollback matches')
    clicks('#search-case')
    until("document.querySelector('#search-result').textContent.endsWith('/1')", 'case-sensitive match')
    clicks('#search-case'); clicks('#search-word')
    until("document.querySelector('#search-result').textContent.endsWith('/2')", 'whole word excludes BEACONwide')
    clicks('#search-close')
    assert page.locator('#search-input').is_hidden()
    workspace()
    page.locator('#ws-group').fill('运维'); page.locator('#ws-alias').fill('日志')
    clicks('#ws-save-group'); assert page.locator('#ws-sessions optgroup').first.get_attribute('label') == '运维'
    page.locator('#ws-name').fill('检查'); page.locator('#ws-text').fill("printf example")
    clicks('#ws-save')
    page.locator('#ws-key-new').select_option('G')
    page.locator('#ws-key-close').select_option('G')
    assert page.locator('#ws-key-close').input_value() == 'W'
    assert page.locator('#ws-notice').inner_text() == '该组合已用于其他操作'
    clicks('#ws-stage')
    assert page.locator('#clip-dialog').is_visible()
    assert page.locator('#clip-draft').input_value() == 'printf example'
    assert keyfile(a).read_bytes() == b'', 'saving/staging a snippet wrote to the terminal'
    clicks('#clip-send')
    eventually(lambda: keyfile(a).read_bytes() == b'printf example', 'explicit paste of exact bytes, no CR')
    # New binding changes actual keyboard handling, survives page reload and does not leak bytes.
    page.locator('.pane.active .xterm-helper-textarea').focus()
    page.keyboard.press('Control+Shift+g')
    until("window.__webterm__.tabCount === 2 && !!window.__webterm__.activeSid", 'new remapped shortcut')
    b = ready(); assert b != a
    assert keyfile(a).read_bytes() == b'printf example'
    workspace()
    selected = page.locator('#ws-sessions optgroup[label="运维"] option').get_attribute('value')
    page.locator('#ws-sessions').select_option(selected)
    clicks('#ws-split')
    assert page.locator('.panes.split [data-slot]').count() == 2
    p0, p1 = (page.locator(f'.pane[data-slot="{i}"]') for i in (0, 1))
    l, r = p0.bounding_box(), p1.bounding_box()
    assert l['x'] + l['width'] <= r['x'] + 2
    p1.click(position={'x':20,'y':30})
    until("window.__webterm__.activeSid === " + repr(a), 'click second pane selects original session')
    page.keyboard.type('alpha')
    eventually(lambda: keyfile(a).read_bytes() == b'printf examplealpha', 'pane B input arrived at A')
    p0.click(position={'x':20,'y':30})
    until("window.__webterm__.activeSid === " + repr(b), 'click first pane selects second session')
    page.keyboard.type('beta')
    eventually(lambda: keyfile(b).read_bytes() == b'beta', 'other pane received its own input')
    assert keyfile(a).read_bytes() == b'printf examplealpha'
    page.set_viewport_size({'width':390,'height':620})
    l, r = p0.bounding_box(), p1.bounding_box()
    assert l['y'] + l['height'] <= r['y'] + 2, 'narrow split should be stacked'
    clicks('.tab.active .close')
    until("window.__webterm__.tabCount === 1 && !document.querySelector('.panes.split')", 'close split member collapses layout without closing survivor')
    page.reload()
    assert ready() == a
    workspace()
    assert page.locator('#ws-group').input_value() == '运维'
    assert page.locator('#ws-alias').input_value() == '日志'
    assert page.locator('#ws-key-new').input_value() == 'G'
    page.locator('#ws-snippets').select_option('检查')
    assert page.locator('#ws-text').input_value() == 'printf example'
    clicks('#ws-remove')
    assert page.locator('#ws-snippets option').count() == 1
    clicks('#ws-key-reset'); assert page.locator('#ws-key-new').input_value() == 'T'
    clicks('#ws-close')
    assert keyfile(a).read_bytes() == b'printf examplealpha', 'refresh or removal typed into a PTY'
    ctx.close()
    print('PASS: 1800-line case/word search, bounded preferences, no automatic snippet execution, split PTY isolation and mobile geometry, reload retention')
