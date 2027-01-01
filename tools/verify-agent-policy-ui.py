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


def main(anthropic=False, dsml=False):
    requests = []

    class Model(BaseHTTPRequestHandler):
        def log_message(self, *_):
            pass

        def do_POST(self):
            assert self.path == ('/v1/messages' if anthropic else '/v1/chat/completions')
            obj = json.loads(self.rfile.read(int(self.headers['Content-Length'])))
            requests.append(obj)
            can_call = bool(obj.get('tools'))
            last = obj['messages'][-1]
            if anthropic:
                result = next((b for b in last['content'] if b['type']=='tool_result'), None)
                observation = result['content'] if result else ''
                result_id = result['tool_use_id'] if result else None
                goal = next((b['text'] for m in reversed(obj['messages']) if m['role']=='user'
                             for b in reversed(m['content']) if b['type']=='text'), '')
            elif dsml:
                observation = last['content'] if last['role']=='user' else ''
                result = last if ('未产生任何输出' in observation or '已执行结束' in observation) else None
                result_id = None
                goal = next((m['content'] for m in reversed(obj['messages']) if m['role']=='user' and '用户请求：' in m['content']), '')
            else:
                result = last if last['role']=='tool' else None
                observation = result['content'] if result else ''
                result_id = result['tool_call_id'] if result else None
                goal = next((m['content'] for m in reversed(obj['messages']) if m['role']=='user'), '')
            correcting = result is not None and '未产生任何输出' in observation
            if can_call and (result is None or correcting):
                command = COMMAND if correcting and '持续无效探针' not in goal else "printf invalid >> must-not-exist\nprintf second"
                if correcting:
                    assert (dsml or result_id == 'fixture-invalid') and '换行' in observation
                    assert not anthropic or result.get('is_error') is True
                args = {'command':command,'purpose':'本地固定探针'}
                tool_id = 'fixture-correct' if correcting else 'fixture-invalid'
                blocks = [{'type':'tool_use','name':'execute_command','id':tool_id,'input':args}]
                msg = {'role':'assistant','content':None,'tool_calls':[{'id':tool_id,'type':'function',
                       'function':{'name':'execute_command','arguments':json.dumps(args)}}]}
                finish = 'tool_calls'
                if dsml:
                    msg = {'role':'assistant','content':(
                        '<｜DSML｜function_calls><｜DSML｜invoke name="execute_command">'
                        '<｜DSML｜parameter name="command" string="true">'+command+
                        '</｜DSML｜parameter></｜DSML｜invoke></｜DSML｜function_calls>')}
                    finish = 'stop'
            else:
                if can_call:
                    assert (dsml or result_id == 'fixture-correct') and 'probe=42' in observation
                    assert not anthropic or not result.get('is_error')
                msg = {'role':'assistant','content':'policy-fixture-finished'}
                blocks = [{'type':'text','text':msg['content']}]
                finish = 'stop'
            payload = ({'id':'msg_fixture','type':'message','role':'assistant','model':'fixture',
                        'content':blocks,'stop_sequence':None,'usage':{'input_tokens':1,'output_tokens':1},
                        'stop_reason':'tool_use' if finish=='tool_calls' else 'end_turn'}
                       if anthropic else {'choices':[{'index':0,'message':msg,'finish_reason':finish}]})
            self.send_response(200)
            self.send_header('Content-Type','application/json')
            self.end_headers()
            self.wfile.write(json.dumps(payload).encode())

    with tempfile.TemporaryDirectory(prefix='wt-policy-ui-') as lab, ThreadingHTTPServer(('127.0.0.1',0),Model) as provider:
        threading.Thread(target=provider.serve_forever,daemon=True).start()
        with socket.socket() as probe:
            probe.bind(('127.0.0.1',0))
            port = probe.getsockname()[1]
        home = Path(lab)
        config = home/'ai.json'
        config.write_text(json.dumps({'enabled':True,'apiKey':'local-fixture-only','baseUrl':f'http://127.0.0.1:{provider.server_port}/v1',
            'protocol':'anthropic' if anthropic else 'openai','model':'fixture','readOnly':False,'memoryEnabled':False,'stream':False,'includeContext':False}))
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
                        expect(page.locator('.ai-notice').filter(has_text='命令包含换行')).to_be_visible()
                        counter=home/'policy-ui.count'
                        assert not counter.exists() and not (home/'must-not-exist').exists()
                        card.get_by_role('button',name='确认执行',exact=True).click()
                        expect(page.locator('.ai-step[data-state=done] .ai-step-output')).to_contain_text('probe=42')
                        expect(page.locator('.ai-state-text')).to_have_text('待命')
                        assert counter.read_text() == 'x' and not (home/'must-not-exist').exists(), 'rejected line ran or approved line ran more than once'
                        ask('持续无效探针')
                        expect(page.locator('.ai-notice.error').last).to_contain_text('本次任务已停止')
                        assert len(requests)==5 and not (home/'must-not-exist').exists()
                        assert counter.read_text()=='x' and page.locator('.ai-step').count()==1
                        page.locator('#ai-panel-settings').click()
                        page.locator('#ai-cfg-readonly').check()
                        page.locator('#ai-cfg-save').click()
                        expect(page.locator('#ai-settings-dialog')).not_to_be_visible()
                        expect(page.locator('.ai-run-scope')).to_contain_text('只读分析')
                        ask('只读任务')
                        expect(page.locator('.ai-msg-user').last).to_have_text('只读任务')
                        expect(page.locator('.ai-state-text')).to_have_text('待命')
                        assert len(requests)==6 and not requests[-1].get('tools') and requests[0].get('tools'), [(r.get('model'),bool(r.get('tools')),[m['role'] for m in r['messages']]) for r in requests]
                        assert counter.read_text()=='x' and page.locator('.ai-step').count()==1
                        page.locator('#ai-panel-settings').click()
                        expect(page.locator('#ai-cfg-readonly')).to_be_checked()
                        page.locator('#ai-audit summary').click()
                        page.locator('#ai-audit-refresh').click()
                        expect(page.locator('#ai-audit-list')).to_contain_text('已批准')
                        expect(page.locator('#ai-audit-list')).to_contain_text('已写入终端')
                        expect(page.locator('#ai-audit-list')).not_to_contain_text('policy-ui.count')
                        print(('Anthropic' if anthropic else 'DeepSeek-DSML' if dsml else 'OpenAI'), 'PASS real Chromium → candidate Rust → local provider → PTY: invalid multiline proposal produced no PTY input; bounded provider correction, one explicit click executed once; settings persisted readOnly, new request omitted tools; metadata-only audit rendered.')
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
    main(anthropic=True)
    main(dsml=True)
