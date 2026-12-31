"""End-to-end support drawer regression to call from the disposable browser/PTY harness."""
import json
from pathlib import Path
from playwright.sync_api import expect

def check_support(page):
    before=page.evaluate("window.__webterm__.activeSid")
    assert before
    page.evaluate("""() => {
      localStorage.setItem('nas-webterm.theme','dark');
      localStorage.setItem('nas-webterm.fontSize','16');
      localStorage.setItem('not-a-backup-key','SYNTHETIC-DO-NOT-EXPORT');
    }""")
    page.locator('#newtab-menu').click()
    page.get_by_role('button',name='诊断与设置备份',exact=True).click()
    dialog=page.locator('#wt-support-dialog')
    dialog.get_by_role('button',name='预览诊断').click()
    text=dialog.locator('pre').inner_text()
    preview=json.loads(text)
    assert set(preview['server'])=={'version','uptimeSeconds','sessions','clients','replayBytes','serverRssKiB'}
    assert preview['server']['sessions']>=1 and preview['server']['serverRssKiB']>0
    assert 'SYNTHETIC-DO-NOT-EXPORT' not in text
    with page.expect_download() as info: dialog.get_by_role('button',name='下载已预览的诊断').click()
    assert json.loads(Path(info.value.path()).read_text())==preview
    with page.expect_download() as info: dialog.get_by_role('button',name='导出显示设置').click()
    backup=json.loads(Path(info.value.path()).read_text())
    assert backup==dict(format='nas-webterm.display-preferences',schema=1,preferences=dict(theme='dark',fontSize=16))
    file=dialog.get_by_label('选择显示设置备份');apply=dialog.get_by_role('button',name='确认恢复预览项')
    def select(raw):
        file.set_input_files(dict(name='input.json',mimeType='application/json',buffer=raw.encode()))
    for invalid in ('x'*4500, json.dumps({**backup,'preferences':{'admin':True}})):
        select(invalid);expect(dialog.locator('[role=status]')).to_contain_text('未更改设置');expect(apply).to_be_disabled()
    backup['preferences']={'theme':'light','fontSize':22}
    select(json.dumps(backup));expect(dialog.locator('[role=status]')).to_contain_text('待恢复');expect(apply).to_be_enabled()
    assert page.evaluate("localStorage.getItem('nas-webterm.theme')")=='dark'
    apply.click();assert page.evaluate("localStorage.getItem('nas-webterm.fontSize')")=='22'
    assert page.evaluate("localStorage.getItem('nas-webterm.theme')")=='light'
    assert page.evaluate("localStorage.getItem('not-a-backup-key')")=='SYNTHETIC-DO-NOT-EXPORT'
    dialog.get_by_role('button',name='关闭',exact=True).click();expect(dialog).to_have_count(0)
    assert page.evaluate("window.__webterm__.activeSid")==before
    print('PASS: actual menu, aggregate health, matching redacted download, backup file, invalid/oversized rejects, preview-only, confirmed restore and retained PTY.')
