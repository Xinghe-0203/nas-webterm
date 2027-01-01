#!/usr/bin/env python3
"""Plain HTTP LAN browser → simulated fnOS rewrite → real private Unix service.
The proxy removes Fetch Metadata, rewrites Host and adds exactly one admin header.
A disposable non-root PTY must still accept keyboard input. No app or host config is changed.
"""
import os, pathlib, select, shutil, socket, socketserver, subprocess, sys, tempfile, threading, time
from playwright.sync_api import sync_playwright
from browser_poll import wait_for_js

class Proxy(socketserver.ThreadingTCPServer):
    allow_reuse_address = True
    daemon_threads = True

class Handler(socketserver.BaseRequestHandler):
    def handle(self):
        client = self.request
        client.settimeout(12)
        raw = b''
        try:
            while b'\r\n\r\n' not in raw:
                chunk = client.recv(8192)
                if not chunk or len(raw) + len(chunk) > 65536: return
                raw += chunk
            head, body = raw.split(b'\r\n\r\n', 1)
            start, *lines = head.split(b'\r\n')
            path = start.decode('ascii').split(' ')[1].split('?',1)[0]
            headers = []
            ws = False
            for line in lines:
                key, _, val = line.partition(b':')
                key = key.lower()
                if key.startswith(b'sec-fetch-') or key.startswith(b'x-trim-') or key in (b'host',b'connection'): continue
                if key == b'upgrade' and val.strip().lower() == b'websocket': ws = True
                headers.append(line)
            headers += [b'Host: private-gateway', b'X-Trim-Isadmin: true', b'Connection: Upgrade' if ws else b'Connection: close']
            self.server.paths.add(path)
            with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as backend:
                backend.connect(self.server.upstream)
                backend.sendall(b'\r\n'.join([start, *headers,b'',b'']) + body)
                while True:
                    ready,_,_ = select.select([client,backend],[],[],15)
                    if not ready: return
                    for source in ready:
                        data = source.recv(32768)
                        if not data: return
                        (backend if source is client else client).sendall(data)
        except (ConnectionError, TimeoutError, OSError):
            return

def run():
    if os.geteuid() == 0: raise RuntimeError("use a disposable non-root test account")
    binary = pathlib.Path(sys.argv[1]).resolve()
    ui = pathlib.Path(sys.argv[2]).resolve()
    with tempfile.TemporaryDirectory(prefix='nwt-proof-',dir='/tmp') as tmp:
        sock = tmp+'/gateway.sock'; marker = pathlib.Path(tmp)/'keyboard-ok'
        env = {'HOME':tmp,'PATH':'/usr/bin:/bin','LANG':'C.UTF-8','TMPDIR':tmp}
        with subprocess.Popen([str(binary),'--socket',sock,'--ui-dir',str(ui),
                    '--gateway-prefix','/app/test','--require-admin','true','--cwd',tmp,'--shell','/bin/bash'],
                    env=env,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL) as process:
            try:
                for _ in range(100):
                    if os.path.exists(sock): break
                    if process.poll() is not None: raise AssertionError("Unix service failed")
                    time.sleep(.05)
                else: raise AssertionError("Unix service not ready")
                with Proxy(('127.0.0.1',0),Handler) as proxy:
                    proxy.upstream=sock; proxy.paths=set()
                    threading.Thread(target=proxy.serve_forever,daemon=True).start()
                    try:
                        with sync_playwright() as pw:
                            browser=pw.chromium.launch(headless=True,executable_path=os.getenv('CHROME_BIN') or shutil.which('google-chrome'),
                                args=['--no-sandbox','--no-proxy-server','--host-resolver-rules=MAP nas-gateway.test 127.0.0.1'])
                            try:
                                page=browser.new_page()
                                page.goto(f'http://nas-gateway.test:{proxy.server_address[1]}/app/test/')
                                assert page.evaluate("!window.isSecureContext"), "must test non-secure HTTP LAN origin"
                                wait_for_js(page, "window.__webterm__?.activeSession()?.connState === 'online'",
                                            timeout=16, message="Private gateway terminal did not connect")
                                page.locator('.pane.active .xterm-helper-textarea').focus()
                                page.keyboard.type("printf '%s' healthy > keyboard-ok")
                                page.keyboard.press('Enter')
                                for _ in range(80):
                                    if marker.exists() and marker.read_text()=='healthy': break
                                    time.sleep(.05)
                                else: raise AssertionError("real keyboard input failed")
                                assert {'/app/test/api/browser-proof','/app/test/api/ws'} <= proxy.paths
                                print('PASS: insecure LAN Chromium → rewritten Host/no Fetch Metadata → authenticated private Unix daemon → real PTY keyboard input.')
                            finally: browser.close()
                    finally: proxy.shutdown()
            finally:
                process.terminate()
                process.wait(timeout=8)
if __name__=='__main__': run()
