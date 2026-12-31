#!/usr/bin/env python3
"""Real Chromium dialog, local mocked metadata. No terminal or tmux process spawned."""
import os, shutil, subprocess, tempfile
from pathlib import Path
from playwright.sync_api import sync_playwright, expect
root = Path(__file__).resolve().parents[1]
with tempfile.TemporaryDirectory() as tmp, sync_playwright() as p:
    js = Path(tmp) / 'dialog.js'
    subprocess.run([str(root/'web/node_modules/.bin/esbuild'), str(root/'web/src/persistent-workspace.ts'),
        '--bundle', '--format=iife', '--global-name=Dialog', f'--outfile={js}'], check=True)
    args = ['--no-sandbox', '--disable-dev-shm-usage']
    # The managed development sandbox may require a single process, but forcing
    # it on native Chrome CI can crash GPU/renderer startup before the page.
    if os.environ.get('WT_CHROME_SINGLE_PROCESS') == '1':
        args += ['--no-zygote', '--disable-gpu', '--single-process']
    browser = p.chromium.launch(executable_path=os.environ.get('CHROME_BIN') or shutil.which('chromium'), headless=True, args=args)
    try:
        page = browser.new_page()
        errors = []
        page.on('pageerror', lambda err: errors.append(str(err)))
        page.route('http://127.0.0.1:18951/', lambda r:r.fulfill(content_type='text/html',
            body='<body><button id="open">Open</button><script src="/bundle.js"></script>'))
        page.route('**/bundle.js', lambda r:r.fulfill(content_type='text/javascript',path=js))
        def cfg(label):
            page.unroute('**/api/config')
            page.route('**/api/config', lambda r:r.fulfill(json={'data':{'workspaceSocket':label}}))
        cfg('nas-webterm')
        page.goto('http://127.0.0.1:18951/')
        page.evaluate("""() => { window.calls=[]; document.querySelector('#open').onclick=()=>
         Dialog.openPersistentWorkspace(x=>window.calls.push(x), '/app/nas-webterm/'); }""")
        def open_dialog():
            page.locator('#open').click()
            expect(page.locator('#workspace-dialog')).to_be_visible()
        field = page.locator('#workspace-name')
        attach = page.get_by_role('button',name='连接工作区')
        open_dialog()
        expect(attach).to_be_enabled()
        field.fill('abc; echo no')
        expect(attach).to_be_disabled()
        page.keyboard.press('Enter')
        assert page.evaluate('window.calls') == []
        field.fill('run-42');page.get_by_text('首次使用：怎样准备工作区？').click()
        expect(page.locator('[data-example]')).to_have_text('TMUX_TMPDIR=/tmp setpriv --no-new-privs tmux -L nas-webterm new-session -d -s run-42')
        attach.click()
        assert page.evaluate('window.calls') == ['"$NAS_WEBTERM_BIN" --attach-workspace run-42']
        cfg('nas-webterm-assistant');open_dialog();page.get_by_text('首次使用：怎样准备工作区？').click()
        expect(page.locator('[data-example]')).to_contain_text('nas-webterm-assistant')
        page.keyboard.press('Escape');expect(page.locator('#workspace-dialog')).to_have_count(0)
        cfg('unexpected');open_dialog()
        expect(attach).to_be_disabled()
        expect(page.get_by_role('status')).to_contain_text('未能读取')
        page.get_by_text('取消', exact=True).click()
        assert len(page.evaluate('window.calls')) == 1
        assert not errors, errors
        print('PASS: Chromium workspace dialog rejects bad name, submit creates one exact attach command, per-edition SSH setup, Esc/cancel, failed metadata fail closed.')
    finally:
        browser.close()
