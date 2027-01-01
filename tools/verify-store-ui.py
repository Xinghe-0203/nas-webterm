#!/usr/bin/env python3
"""Store UI contract regression. Run against disposable, loopback production builds.
Only profile and provider API replies are fixtures; app rendering, navigation, docs,
terminal session creation/PTY, keyboard, storage, and WebSocket are real. No LLM calls.
"""
import argparse
import re
from pathlib import Path
from urllib.parse import urlparse
from playwright.sync_api import sync_playwright, expect

def main():
    a=argparse.ArgumentParser(description=__doc__)
    a.add_argument('--plain',required=True); a.add_argument('--ai',required=True)
    a.add_argument('--chromium'); a.add_argument('--screenshots',type=Path)
    opts=a.parse_args()
    assert all(urlparse(url).hostname in ('127.0.0.1','localhost','::1') for url in (opts.plain,opts.ai))
    if opts.screenshots: opts.screenshots.mkdir(parents=True,exist_ok=True)
    with sync_playwright() as pw:
        browser=pw.chromium.launch(executable_path=opts.chromium,args=['--disable-dev-shm-usage','--disable-gpu'])
        try:
            for flavor,url,w,h,theme in [('plain',opts.plain,1200,760,'dark'),('ai',opts.ai,390,844,'light')]:
                package='nas-webterm' + ('-ai' if flavor=='ai' else '')
                ctx=browser.new_context(viewport={'width':w,'height':h},has_touch=flavor=='ai',device_scale_factor=1)
                try:
                    p=ctx.new_page()
                    error=[]; p.on('pageerror',lambda exc:error.append(str(exc)))
                    p.add_init_script(f"localStorage.setItem('nas-webterm.theme','{theme}')")
                    uid=17223; session_error=False; outbound=[]
                    def config(r):
                        response=r.fetch(); data=response.json()
                        data['data'].update(executionProfile='store', terminalUid=uid, terminalAccount=package,
                            workspaceAttach=False, appName=package)
                        r.fulfill(response=response,json=data)
                    p.route('**/api/config',config)
                    def model_config(r):
                        if r.request.method=='POST':
                            patch=r.request.post_data_json; outbound.append(('save',patch)); model.update({k:v for k,v in patch.items() if k in model and k not in ('readOnly','executionProfile','aiPolicy')})
                            if patch.get('apiKey'): model['hasKey']=True
                        r.fulfill(json={'ok':True,'data':model})
                    model=dict(executionProfile='store',aiPolicy='readOnly',readOnly=True,enabled=False,hasKey=False,
                        protocol='openai',baseUrl='https://model.example.invalid',model='example-model', includeContext=False,
                        memoryEnabled=False,temperature=0.7,maxTokens=1024,contextWindow=8000,stream=True,reasoningEffort='')
                    def probe(r):
                        outbound.append(('test',r.request.post_data_json))
                        r.fulfill(json={'ok':True,'data':{'limited':True,'warning':'fixture'}})
                    def start(r):
                        outbound.append(('start',r.request.post_data_json))
                        r.fulfill(status=409,json={'ok':False,'error':'fixture: no upstream model call'})
                    p.route('**/api/ai/agent',start)
                    p.route('**/api/ai/config',model_config); p.route('**/api/ai/test',probe)
                    p.route('**/api/sessions',lambda r: r.fulfill(status=503,body='offline fixture') if session_error else r.continue_())
                    p.goto(url)
                    expect(p.locator('#conn')).to_have_class(re.compile(r'online'))
                    expect(p).to_have_title('Nas终端 AI' if flavor=='ai' else 'Nas终端')
                    p.locator('#newtab-menu').click(); expect(p.locator('#menu')).not_to_contain_text('连接持久工作区')
                    p.get_by_role('button',name='访问与权限').click()
                    dlg=p.get_by_role('dialog',name='访问与权限')
                    expect(dlg).to_contain_text('应用专用账户'); expect(dlg).to_contain_text(package+' (UID 17223)')
                    assert p.evaluate('document.documentElement.scrollWidth <= innerWidth')
                    if opts.screenshots and flavor=='plain': p.screenshot(path=str(opts.screenshots/'store-access-desktop.png'))
                    for name in ['隐私政策','用户协议','权限说明','第三方许可']:
                        btn=dlg.get_by_role('button',name=name); btn.click()
                        doc=p.get_by_role('dialog',name=name); expect(doc.locator('.access-document h3').first).to_be_visible()
                        expect(doc.locator('.access-document')).not_to_be_empty()
                        p.keyboard.press('Escape'); expect(btn).to_be_focused()
                    p.keyboard.press('Escape')
                    if flavor=='plain':
                        assert p.locator('[id^="ai-"]').count()==0
                        # Never mislabel an unexpected privileged account as restricted.
                        uid=0; p.reload(); p.locator('#newtab-menu').click(); p.get_by_role('button',name='访问与权限').click()
                        expect(dlg).to_contain_text('运行身份未确认')
                        p.keyboard.press('Escape')
                        # A failed list is not an empty terminal. Retry restores rather than creates.
                        session_error=True; p.reload(); expect(p.locator('#empty-new')).to_have_text('重新连接')
                        expect(p.locator('#empty-title')).to_have_text('暂时无法读取会话')
                        session_error=False; p.locator('#empty-new').click()
                        expect(p.locator('#conn')).to_have_class(re.compile(r'online'))
                    else:
                        p.locator('#newtab-menu').click(); p.get_by_role('button',name='AI 设置').click()
                        form=p.locator('#ai-settings-dialog')
                        expect(form.locator('#ai-cfg-readonly')).to_be_checked(); expect(form.locator('#ai-cfg-readonly')).to_be_disabled()
                        expect(form.locator('#ai-cfg-memory')).to_be_hidden()
                        expect(form.locator('#ai-cfg-context')).not_to_be_checked()
                        expect(form.locator('#ai-cfg-key-hint')).to_contain_text('重启')
                        if opts.screenshots: p.screenshot(path=str(opts.screenshots/'store-model-mobile.png'))
                        form.locator('#ai-view-privacy').click(); expect(p.get_by_role('dialog',name='隐私政策').locator('.access-document h3').first).to_be_visible()
                        p.keyboard.press('Escape'); expect(form.locator('#ai-view-privacy')).to_be_focused()
                        form.locator('#ai-cfg-test').click()
                        assert not outbound; expect(form.locator('#ai-cfg-consent')).to_be_focused()
                        form.locator('#ai-cfg-key').fill('fixture-only'); form.locator('#ai-cfg-enabled').check(); form.locator('#ai-cfg-save').click(); assert not outbound
                        form.locator('#ai-cfg-base').fill('http://model.example.invalid'); form.locator('#ai-cfg-consent').check()
                        form.locator('#ai-cfg-test').click(); assert not outbound
                        expect(form.locator('#ai-cfg-base')).to_be_focused()
                        form.locator('#ai-cfg-base').fill('https://model.example.invalid')
                        form.locator('#ai-cfg-consent').check(); form.locator('#ai-cfg-test').click()
                        expect(form.locator('#ai-cfg-status')).to_contain_text('接口已响应')
                        assert len(outbound)==1 and outbound[0][0]=='test' and outbound[0][1]['externalProcessingConsent'] is True
                        form.locator('#ai-cfg-model').fill('changed-model'); expect(form.locator('#ai-cfg-consent')).not_to_be_checked()
                        form.locator('#ai-cfg-save').click(); assert len(outbound)==1
                        form.locator('#ai-cfg-consent').check(); form.locator('#ai-cfg-save').click()
                        expect(form).not_to_be_visible()
                        assert len(outbound)==2 and outbound[1][0]=='save' and outbound[1][1]['externalProcessingConsent'] is True
                        assert not outbound[1][1]['memoryEnabled'] and outbound[1][1]['readOnly']
                        expect(p.locator('#ai-launcher')).to_be_visible(); p.locator('#ai-launcher').click()
                        composer=p.get_by_role('textbox',name='给 AI 发消息'); composer.fill('frontend fixture')
                        with p.expect_request('**/api/ai/agent'): composer.press('Enter')
                        expect(p.locator('#ai-dock')).to_contain_text('fixture: no upstream model call')
                        assert len(outbound)==3 and outbound[2][1]['externalProcessingConsent'] is True
                        assert outbound[2][1]['consentScope']==dict(protocol='openai',baseUrl='https://model.example.invalid',model='changed-model',includeContext=False)
                        assert 'apiKey' not in outbound[2][1], 'credential leaked into run scope'
                        # A new page must not reuse a previous page's consent for the running service.
                        p.reload(); expect(p.locator('#conn')).to_have_class(re.compile(r'online'))
                        p.locator('#ai-launcher').click()
                        composer.fill('preserve unsent draft'); composer.press('Enter'); expect(form).to_be_visible()
                        assert len(outbound)==3 and composer.input_value()=='preserve unsent draft'
                    assert not error,error
                    print(flavor+': real DOM/PTY, profile, legal dialog and focus, mobile/layout, policy/error paths passed.')
                finally: ctx.close()
        finally: browser.close()
if __name__=='__main__': main()
