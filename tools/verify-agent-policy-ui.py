#!/usr/bin/env python3
"""A local Chromium + candidate Rust + real PTY test. No external credentials or targets."""
import json
import os
import shutil
import socket
import subprocess
import tempfile
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.request import urlopen
from playwright.sync_api import sync_playwright, expect
from browser_poll import wait_for_js

ROOT = Path(__file__).resolve().parents[1]
# The literal word inside printf exercises the risk flag; it is never a program.
COMMAND = """printf '%s' 'mkfs' > /dev/null; printf x >> policy-ui.count; printf 'probe=42'"""


def main():
    requests = []

    class Model(BaseHTTPRequestHandler):
        def log_message(self, *_):
            pass

        def do_POST(self):
            assert self.path == '/v1/chat/completions'
            obj = json.loads(self.rfile.read(int(self.headers['Content-Length'])))
            requests.append(obj)
            can_call = bool(obj.get('tools'))
            if can_call and obj['messages'][-1]['role'] != 'tool':
                msg = {'role':'assistant','content':None,'tool_calls':[{
                    'id':'fixture-call','type':'function','function':{
                        'name':'execute_command','arguments':json.dumps({'command':COMMAND, 'purpose':'本地固定探针'})}}]}
                finish = 'tool_calls'
            else:
                msg = {'role':'assistant','content':'policy-fixture-finished'}
                finish = 'stop'
            self.send_response(200)
            self.send_header('Content-Type','application/json')
            self.end_headers()
            self.wfile.write(json.dumps({'choices':[{'index':0,'message':msg,'finish_reason':finish}]}).encode())

    with tempfile.TemporaryDirectory(prefix='wt-policy-ui-') as lab, ThreadingHTTPServer(('127.0.0.1',0),Model) as provider:
        threading.Thread(target=provider.serve_forever,daemon=True).start()
        with socket.socket() as probe:
            probe.bind(('127.0.0.1',0))
            port = probe.getsockname()[1]
        home = Path(lab)
        config = home/'ai.json'
        config.write_text(json.dumps({'enabled':True,'apiKey':'local-fixture-only','baseUrl':f'http://127.0.0.1:{provider.server_port}/v1',
            'model':'fixture','readOnly':False,'memoryEnabled':False,'stream':False,'includeContext':False}))
        base = f'http://127.0.0.1:{port}/app/nas-webterm'
        with (home/'service.log').open('w') as log:
            proc = subprocess.Popen([os.getenv('WT_BIN',str(ROOT/'rust/target/debug/nas-webterm')), '--port',str(port),'--host','127.0.0.1',
                '--ui-dir',os.getenv('WT_UI',str(ROOT/'app/ui')),'--app-name','policy-ui-fixture','--gateway-prefix','/app/nas-webterm',
                '--shell','/bin/bash','--require-admin','false','--cwd',lab,'--ai-config',str(config)],
                env={'HOME':lab,'PATH':'/usr/local/bin:/usr/bin:/bin','TERM':'xterm-256color','LANG':'C.UTF-8'},stdout=log,stderr=log)
            try:
                for _ in range(100):
                    assert proc.poll() is None, 'candidate exited'
                    try:
                        with urlopen(base+'/api/healthz',timeout=1) as r:
                            assert json.load(r)['data']['app']=='policy-ui-fixture'
                        break
                    except OSError:
                        time.sleep(.05)
                else:
                    raise RuntimeError('candidate not ready')
                with sync_playwright() as p:
                    browser=p.chromium.launch(executable_path=os.getenv('CHROME_BIN') or shutil.which('chromium'),
                        args=['--no-sandbox','--disable-dev-shm-usage','--disable-gpu'])
                    try:
                        page=browser.new_page()
                        page.set_default_timeout(10000)
                        page.goto(base+'/')
                        wait_for_js(page, 'window.__webterm__?.activeSession()?.connState === "online"',
                                    message="Agent policy terminal did not connect")
                        page.locator('#ai-launcher').click()
                        def ask(text):
                            page.locator('.ai-input').fill(text)
                            page.locator('.ai-send').click()
                        ask('校验固定探针')
                        card=page.locator('.ai-step[data-state=pending]')
                        expect(card.locator('.ai-step-code')).to_have_text(COMMAND)
                        card.get_by_role('button',name='核对命令',exact=True).click()
                        confirm=card.get_by_role('button',name='再次确认执行',exact=True)
                        expect(confirm).to_be_visible()
                        counter=home/'policy-ui.count'
                        assert not counter.exists(), 'arming wrote to the PTY'
                        confirm.click()
                        expect(page.locator('.ai-step[data-state=done] .ai-step-output')).to_contain_text('probe=42')
                        expect(page.locator('.ai-state-text')).to_have_text('待命')
                        assert counter.read_text() == 'x','fixture executed more than once'
                        page.locator('#ai-panel-settings').click()
                        page.locator('#ai-cfg-readonly').check()
                        page.locator('#ai-cfg-save').click()
                        expect(page.locator('#ai-settings-dialog')).not_to_be_visible()
                        expect(page.locator('.ai-run-scope')).to_contain_text('只读分析')
                        ask('只读任务')
                        expect(page.locator('.ai-msg-user').last).to_have_text('只读任务')
                        expect(page.locator('.ai-state-text')).to_have_text('待命')
                        assert len(requests)==3 and not requests[-1].get('tools') and requests[0].get('tools'), [(r.get('model'),bool(r.get('tools')),[m['role'] for m in r['messages']]) for r in requests]
                        assert counter.read_text()=='x' and page.locator('.ai-step').count()==1
                        page.locator('#ai-panel-settings').click()
                        expect(page.locator('#ai-cfg-readonly')).to_be_checked()
                        page.locator('#ai-audit summary').click()
                        page.locator('#ai-audit-refresh').click()
                        expect(page.locator('#ai-audit-list')).to_contain_text('已批准')
                        expect(page.locator('#ai-audit-list')).to_contain_text('已写入终端')
                        expect(page.locator('#ai-audit-list')).not_to_contain_text('policy-ui.count')
                        print('PASS real Chromium → candidate Rust → local provider → PTY: arm had no effect, explicit 2nd click executed once; settings persisted readOnly, new request omitted tools; metadata-only audit rendered.')
                    finally:
                        browser.close()
            finally:
                proc.terminate()
                try:
                    proc.wait(timeout=4)
                except subprocess.TimeoutExpired:
                    proc.kill(); proc.wait(timeout=2)
                provider.shutdown()


if __name__=='__main__':
    main()
