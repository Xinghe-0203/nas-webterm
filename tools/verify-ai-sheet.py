#!/usr/bin/env python3
"""Actual touch/pointer/keyboard gestures on the shipped UI + private loopback PTY.
Usage: WT_BIN=... WT_UI=... CHROME_BIN=... python3 tools/verify-ai-sheet.py [--screenshots DIR]
The model's deterministic SSE fixture does NOT execute or approve a command.
"""
import argparse
import importlib.util
import os
from pathlib import Path
from playwright.sync_api import sync_playwright

spec = importlib.util.spec_from_file_location('fixture', Path(__file__).with_name('verify-mobile-keys.py'))
t = importlib.util.module_from_spec(spec)
spec.loader.exec_module(t)
cli = argparse.ArgumentParser()
cli.add_argument('--screenshots', type=Path)
folder = cli.parse_args().screenshots
if folder: folder.mkdir(parents=True, exist_ok=True)

SCRIPT = r"""
window.calls=[];
const real=window.fetch.bind(window);
window.fetch=async (url,o={})=>{
  const path = new URL(url,location.href).pathname;
  if(!path.includes('/api/ai/')) return real(url,o);
  window.calls.push(path.split('/').at(-1));
  if(path.endsWith('/config'))return Response.json({ok:true,data:{enabled:true,hasKey:true,model:'本地验收模型',readOnly:false}});
  if(path.endsWith('/agent'))return new Response(new ReadableStream({start(controller){
    let seq=0;
    window.ev=(type,args={})=>controller.enqueue(new TextEncoder().encode('id: '+(++seq)+'\ndata: '+JSON.stringify({type,step:0,runId:'demo',...args})+'\n\n'));
    window.done=()=>{ev('done');controller.close()};
  }}),{headers:{'content-type':'text/event-stream','x-run-id':'demo','x-conversation-id':'example'}});
  return new Response('',{status:409});
};
"""
with t.fixture() as (_, _server, base), sync_playwright() as pw:
    b = pw.chromium.launch(executable_path=os.environ.get('CHROME_BIN','chromium'),args=['--no-sandbox','--disable-dev-shm-usage'])
    m = b.new_page(viewport={'width':390,'height':800},screen={'width':390,'height':800},
                   has_touch=True,is_mobile=True,reduced_motion='reduce',locale='zh-CN')
    m.add_init_script(SCRIPT)
    session = m.context.new_cdp_session(m)
    errors=[]
    m.on('pageerror',lambda e: errors.append(str(e)))
    m.goto(base)
    def wait(expr): t.eventually(lambda:m.evaluate(expr),expr)
    wait("window.__webterm__?.activeSession()?.connState==='online'")
    dock=m.locator('#ai-dock'); handle=dock.locator('.ai-sheet-handle'); draft=m.locator('.ai-input')
    focus=lambda el:el.evaluate('e=>e===document.activeElement')
    snap=lambda sz: t.eventually(lambda:dock.get_attribute('data-sheet-size')==sz,sz)
    def tap(el):
        r=el.bounding_box()
        pos={'x':r['x']+r['width']/2,'y':r['y']+r['height']/2,'id':1}
        session.send('Input.dispatchTouchEvent',{'type':'touchStart','touchPoints':[pos]})
        session.send('Input.dispatchTouchEvent',{'type':'touchEnd','touchPoints':[]})
    def swipe(delta,cancel=False):
        h=handle.bounding_box()
        x=int(h['x']+h['width']/2); y=int(h['y']+h['height']/2)
        for i in range(7):
            session.send('Input.dispatchTouchEvent',{'type':'touchStart' if not i else 'touchMove',
                         'touchPoints':[{'x':x,'y':int(y+delta*i/6),'id':1}]})
        session.send('Input.dispatchTouchEvent',{'type':'touchCancel' if cancel else 'touchEnd','touchPoints':[]})
    def window_size(width,height):
        session.send('Emulation.setDeviceMetricsOverride',{'width':width,'height':height,'deviceScaleFactor':1,
                     'mobile':True,'screenWidth':390,'screenHeight':800})
    launcher=m.locator('#ai-launcher')
    tap(launcher); snap('half')
    assert m.locator('#touch-keys').is_hidden()
    half=dock.bounding_box()['height']
    geometry=m.evaluate("({cols:__webterm__.activeSession().term.cols,rows:__webterm__.activeSession().term.rows})")
    assert dock.evaluate("e=>e.hasAttribute('data-sheet')") and focus(handle) and not focus(draft)
    assert handle.evaluate("e=>getComputedStyle(e.parentNode).animationName")== 'none'
    assert 290<half<520
    draft.fill('尚未发送的草稿')
    # Resize with a genuine touch sequence; never take draft focus.
    swipe(-100); snap('full')
    assert dock.bounding_box()['height']>half+150 and focus(draft)
    assert handle.get_attribute('aria-pressed')=='true'
    assert geometry==m.evaluate("({cols:__webterm__.activeSession().term.cols,rows:__webterm__.activeSession().term.rows})")
    assert m.evaluate('''()=>{const s=document.querySelector('.pane.active .xterm-screen').getBoundingClientRect();
      return document.querySelector('#ai-dock').getBoundingClientRect().bottom <= s.bottom-s.height/__webterm__.activeSession().term.rows+1;}''')
    swipe(110,cancel=True); snap('full'); assert focus(draft)
    assert not dock.evaluate("e=>e.hasAttribute('data-sheet-drag')")
    swipe(100);snap('half')
    swipe(100);dock.wait_for(state='hidden')
    tap(launcher)
    dock.wait_for(state='visible', timeout=3000)
    assert draft.input_value()=='尚未发送的草稿' and focus(handle), (draft.input_value(), m.evaluate("document.activeElement.outerHTML.slice(0,250)"), dock.is_visible())
    handle.focus(); m.keyboard.press('Space');snap('full');m.keyboard.press('Enter');snap('half')
    # A request-desktop-site sized document in the same physical phone, with a
    # resized visible area like an open keyboard; no duplicate fit feedback.
    window_size(980,510)
    assert handle.is_visible() and draft.input_value()=='尚未发送的草稿'
    for h in [375,480,335,525]:
        window_size(390,h)
        wait("""()=>{const v=visualViewport,a=document.querySelector('.ai-input').getBoundingClientRect();
          return a.height>0 && a.top>=v.offsetTop && a.bottom<=v.offsetTop+v.height+1;}""")
    window_size(390,800)
    # Trigger an actual live approval card via the product composer, then
    # revisit it without granting authority (independent of the approval API).
    draft.fill('检查系统运行状态');tap(m.locator('.ai-send'))
    wait('typeof window.ev==="function"')
    m.evaluate("""ev('start',{maxSteps:8});ev('thinking_start');ev('thinking',{text:'准备检查当前会话状态。'});ev('thinking_end',{seconds:2});
      ev('command',{command:'printf ok',danger:true,purpose:'展示一条等待审阅的命令',reason:'本地测试的风险标记',needsApproval:true})""")
    pending=m.locator('.ai-step[data-state="pending"]')
    pending.wait_for(); assert pending.get_attribute('data-risk')=='high'
    tap(handle);snap('full')
    assert m.locator('.ai-think-head').get_attribute('aria-expanded')=='false'
    if folder: m.screenshot(path=folder/'mobile-sheet-full-approval.png')
    swipe(100);snap('half');swipe(100);dock.wait_for(state='hidden');tap(launcher)
    assert pending.is_visible() and m.evaluate("calls.filter(x=>x==='agent').length") == 1
    assert m.evaluate("calls.every(x=>['config','agent'].includes(x))")
    assert m.locator('.ai-step button',has_text='确认执行').is_enabled()
    m.evaluate("done()");wait("document.querySelector('#ai-dock').dataset.busy==='0'")
    assert m.locator('.ai-step').get_attribute('data-state')=='stopped', 'No fake success'
    tap(handle);snap('full')
    m.locator('.ai-think-head').click()
    if folder: m.screenshot(path=folder/'mobile-sheet-full-rounds.png')
    tap(handle);snap('half')
    if folder: m.screenshot(path=folder/'mobile-sheet-half.png')
    assert m.locator('#touch-keys').is_hidden(), 'A sheet/launcher gesture activated an unrelated footer control'
    assert not errors, errors
    print('PASS: touch drag half/full/close, cancel, click suppression, keys, focus, keyboard-size emulation, desktop-site width, draft/live approval and session continuity, reduced motion')
    d=b.new_page(viewport={'width':1050,'height':790},locale='zh-CN',reduced_motion='reduce')
    d.goto(base);t.eventually(lambda:d.evaluate("window.__webterm__?.activeSession()?.connState==='online'"),'desktop PTY online')
    d.locator('#ai-launcher').click()
    pane=d.locator('#ai-dock')
    assert d.locator('.ai-sheet-handle').is_hidden() and focus(d.locator('.ai-input'))
    grip=d.locator('.ai-grip');rect=pane.bounding_box();r=grip.bounding_box()
    x,y=r['x']+7,r['y']+7
    d.mouse.move(x,y);d.mouse.down();d.mouse.move(x-50,y-20,steps=5);d.mouse.up()
    assert pane.bounding_box()['width']>rect['width']+35 and d.evaluate("!!localStorage.getItem('nas-webterm.aiBubble')")
    print('PASS: fine-pointer desktop floating resize and persisted desktop dimensions')
    b.close()
