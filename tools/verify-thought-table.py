#!/usr/bin/env python3
"""Chromium/real loopback PTY + bundled UI, scripted provider events (no credentials).
WT_BIN=... WT_UI=... CHROME_BIN=... python3 tools/verify-thought-table.py [--screenshots dir]
"""
import argparse
import importlib.util
import os
from pathlib import Path
from playwright.sync_api import sync_playwright

# Share the dedicated temporary PTY fixture, never attach to an existing NAS.
spec = importlib.util.spec_from_file_location("touch_fixture", Path(__file__).with_name("verify-mobile-keys.py"))
touch = importlib.util.module_from_spec(spec)
spec.loader.exec_module(touch)
opts = argparse.ArgumentParser()
opts.add_argument("--screenshots", type=Path)
args = opts.parse_args()
if args.screenshots:
    args.screenshots.mkdir(parents=True, exist_ok=True)

INIT = r"""
localStorage.setItem('nas-webterm.aiConversation', 'previous');
window.testRequests=[]; window.historyReads=0;
const originalFetch=window.fetch.bind(window), heads={'content-type':'text/event-stream','x-run-id':'demo','x-conversation-id':'live-chat'};
window.fetch=async (url,opts={})=>{
 const path=new URL(url,location.href).pathname;
 if(path.endsWith('/api/ai/config'))return Response.json({ok:true,data:{enabled:true,hasKey:true,model:'本地测试模型',readOnly:true}});
 if(path.endsWith('/api/ai/agent')){window.testRequests.push(JSON.parse(opts.body));let seq=0;return new Response(new ReadableStream({start(c){
  window.emit=(type,step=0,extra={})=>c.enqueue(new TextEncoder().encode('id: '+(++seq)+'\ndata: '+JSON.stringify({type,step,...extra})+'\n\n'));
  window.finish=()=>{window.emit('done');c.close();};
 }}),{headers:heads});}
 if(path.endsWith('/api/ai/history'))return Response.json({ok:true,data:{items:[{id:'previous',title:'保留的记录',createdAt:1,updatedAt:2,turns:1,preview:''}]}});
 if(path.endsWith('/api/ai/history/previous')){window.historyReads++;return Response.json({ok:true,data:{id:'previous',title:'保留的记录',createdAt:1,updatedAt:2,turns:[{user:'归档测试',assistant:'',at:1,blocks:[
  {type:'thinking',step:1,text:'第一条记录',seconds:3},{type:'text',text:'第一次回复'},
  {type:'thinking',step:4,text:'又一条记录',seconds:6},{type:'text',text:'最后的回复'}
 ]},{user:'旧版记录',assistant:'',at:1,blocks:[{type:'thinking',text:'没有编号的历史记录'}]}]}});}
 return originalFetch(url,opts);
};"""
with touch.fixture() as (_, _server, base), sync_playwright() as pw:
    browser = pw.chromium.launch(executable_path=os.environ.get('CHROME_BIN','chromium'), args=['--no-sandbox','--disable-dev-shm-usage'])
    for theme in ['dark', 'light']:
        p = browser.new_page(viewport={'width':410,'height':820},has_touch=True,is_mobile=True,
                             locale='zh-CN', color_scheme=theme, device_scale_factor=1)
        p.add_init_script(INIT)
        p.goto(base)
        wait = lambda check: touch.eventually(lambda: p.evaluate(check), check)
        wait("window.__webterm__?.activeSession()?.connState==='online'")
        p.evaluate("(t)=>document.documentElement.dataset.theme=t",theme)
        toggle = p.locator('#ai-launcher')
        close = p.locator('#ai-panel-close')
        toggle.click()
        group, head = p.locator('.ai-think'), p.locator('.ai-think-head')
        assert not p.locator('.ai-msg-user').count() and p.evaluate('window.historyReads') == 0
        p.locator('.ai-input').fill('查看终端会话状态')
        p.locator('.ai-send').click()
        wait("typeof window.emit==='function'")
        assert p.evaluate("window.testRequests[0].conversationId==='' && !window.testRequests[0].messages.length")
        p.evaluate("emit('start',0,{readOnly:true,maxSteps:8}); emit('thinking_start');emit('thinking_end');")
        assert group.count() == 0
        p.evaluate("emit('thinking_start',1);emit('thinking',1,{text:'检查当前会话的状态与已记录的连接信息。'});")
        group.wait_for()
        assert head.get_attribute('aria-expanded')=='false'
        p.evaluate("emit('thinking_end',1,{seconds:3});emit('md',1,{text:'已收到会话状态。'});emit('thinking_start',4);emit('thinking',4,{text:'核对最近一次的连接状态。'});")
        wait("document.querySelectorAll('.ai-think-row').length===2")
        assert head.get_attribute('aria-expanded')=='false'
        assert group.count() == 1 and '进行中' in head.inner_text()
        # Hiding a running conversation does not stop or restart it.
        close.click(); toggle.click()
        before = p.locator('.ai-msg-user').inner_text()
        assert '查看终端会话状态' in before and len(p.evaluate('window.testRequests')) == 1
        if args.screenshots: p.screenshot(path=args.screenshots/f'thinking-{theme}-collapsed.png')
        head.click()
        rows=p.locator('.ai-think-row')
        assert rows.all_text_contents()==['第 2 轮','第 5 轮']
        assert all(r.get_attribute('aria-expanded')=='false' for r in rows.all())
        rows.nth(1).focus()
        p.keyboard.press('Enter')
        assert rows.nth(1).get_attribute('aria-expanded')=='true' and rows.first.get_attribute('aria-expanded')=='false'
        p.evaluate("emit('thinking',4,{text:'当前展示的是只读检查，不修改系统配置。'});emit('thinking_end',4,{seconds:5});emit('md',4,{text:'连接正常，可继续使用终端。'});window.finish()")
        wait("document.querySelector('#ai-dock').dataset.busy==='0'")
        assert '8 秒' in head.inner_text() and '已结束' in head.inner_text()
        assert rows.nth(1).get_attribute('aria-expanded')=='true' and rows.nth(1).evaluate('e=>e===document.activeElement')
        assert group.locator('.ai-think-detail').nth(1).is_visible() and not group.locator('.ai-think-detail').first.is_visible()
        assert p.evaluate("!document.querySelector('.ai-think-grid').parentElement.scrollLeft && document.querySelector('.ai-think-grid').clientWidth <= document.querySelector('.ai-think-body').clientWidth")
        if args.screenshots: p.screenshot(path=args.screenshots/f'thinking-{theme}-expanded.png')
        # An incoming invisible delta and a user-requested disclosure must not
        # force a reader who scrolled away from the bottom back to the bottom.
        p.locator('.ai-input').fill('滚动回归'); p.locator('.ai-send').click()
        wait("window.testRequests.length===2")
        p.evaluate("emit('md',0,{text:'足够长的回复。\\n\\n'.repeat(100)});emit('thinking_start');emit('thinking',0,{text:'第一条'});")
        wait("document.querySelectorAll('.ai-think').length===2 && document.querySelector('.ai-thread').scrollHeight > 1200")
        p.evaluate("document.querySelector('.ai-thread').scrollTop=36")
        p.evaluate("() => new Promise(ok=>requestAnimationFrame(()=>requestAnimationFrame(ok)))")
        p.evaluate("emit('thinking',0,{text:'更多'.repeat(1500)});emit('thinking_end',0,{seconds:1});window.finish()")
        wait("document.querySelector('#ai-dock').dataset.busy==='0'")
        assert abs(p.locator('.ai-thread').evaluate('e=>e.scrollTop')-36)<3
        # Preserve drafts and their corresponding visible answer when briefly hidden.
        p.locator('.ai-input').fill('我的草稿');close.click();toggle.click()
        assert p.locator('.ai-input').input_value()=='我的草稿' and group.count()==2
        p.locator('.ai-input').fill('');close.click();toggle.click()
        assert group.count()==0 and p.locator('.ai-msg-user').count()==0
        p.locator('#ai-panel-history').click()
        p.locator('.ai-history-open').click()
        wait("document.querySelectorAll('.ai-think').length===2")
        assert p.evaluate("window.historyReads") == 1
        assert all(h.get_attribute('aria-expanded')=='false' for h in head.all())
        assert [r.text_content() for r in rows.all()]==['第 2 轮','第 5 轮','记录 1']
        assert '9 秒' in head.first.inner_text() and '1 条记录' in head.nth(1).inner_text()
        head.nth(1).click()
        assert '—' in group.nth(1).inner_text()
        assert p.evaluate("""[...document.querySelector('.ai-thread').children].filter(e=>e.matches('.ai-msg,.ai-think')).map(e=>e.matches('.ai-think')?'table':e.textContent).join('|') === '归档测试|table|第一次回复|最后的回复|旧版记录|table'""")
        p.locator('.ai-input').fill('继续旧记录');p.locator('.ai-send').click()
        wait("window.testRequests.length===3")
        assert p.evaluate("window.testRequests[2].conversationId") == 'previous'
        p.evaluate("emit('thinking_start');emit('thinking_end');window.finish()")
        wait("document.querySelector('#ai-dock').dataset.busy==='0'")
        assert group.count()==2
        p.close()
        print(f'PASS: {theme} mobile, blank launch, explicit history, draft/live task continuity, per-turn/per-round disclosures, keyboard/focus, total/unknown duration, no empty rows',flush=True)
    browser.close()
