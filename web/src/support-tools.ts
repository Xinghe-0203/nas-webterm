import { apiFetch as fetch } from './browser-proof';
import { withRequestTimeout } from './requestTimeout';
import { displayBackup, MAX_FILE, parseBackup, readPreferences, restorePreferences, safeHealth, type EventKind, type Preferences } from './support-data';
import './support-tools.css';

const since = performance.now();
const events: {afterSeconds: number; kind: EventKind}[] = [];
function note(kind: EventKind) {
  events.push({afterSeconds: Math.floor((performance.now()-since)/1000), kind});
  if (events.length > 32) events.shift();
}
for (const kind of ['online','offline'] as const) window.addEventListener(kind, () => note(kind));
document.addEventListener('visibilitychange', () => note(document.hidden ? 'background' : 'foreground'));
function download(filename: string, data: unknown) {
  const href = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2) + '\n'], {type: 'application/json'}));
  const link = document.createElement('a');
  link.href = href; link.download = filename;
  document.body.append(link); link.click(); link.remove();
  window.setTimeout(() => URL.revokeObjectURL(href), 1000);
}
function make<K extends keyof HTMLElementTagNameMap>(tag: K, text?: string): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag); if (text) el.textContent = text; return el;
}
function button(label: string, action: () => void) {
  const b = make('button', label); b.type='button'; b.onclick=action; return b;
}
function healthUrl() {
  const base = document.documentElement.dataset.fnBase || './';
  const url = new URL((base.includes('__FN_') ? '.' : base).replace(/\/?$/, '/')+'api/healthz', location.href);
  if (url.origin !== location.origin) throw new Error('unexpected origin');
  return url;
}
export function openSupportTools(): void {
  if (document.getElementById('wt-support-dialog')) return;
  const dlg = make('dialog'); dlg.id='wt-support-dialog'; dlg.setAttribute('aria-labelledby','wt-support-title');
  const title = make('h2','诊断与设置备份'); title.id='wt-support-title';
  const status = make('p',''); status.setAttribute('role','status');
  const diagnostics = make('output','正在读取当前实例…'); diagnostics.className='wt-support-stats';
  const report = make('pre'); report.tabIndex=0; report.hidden=true;
  let snapshot: ReturnType<typeof safeHealth> = null;
  let reading = false;
  const refresh = async () => {
    if (reading) return; reading = true; snapshot = null; saveReport.disabled=true; dlDiag.disabled=true; reload.disabled=true; report.hidden=true; report.textContent='';
    try {
      snapshot = await withRequestTimeout(async(signal) => {
        const r = await fetch(healthUrl(), {signal, credentials:'same-origin', redirect:'error', cache:'no-store'});
        if (!r.ok) throw new Error('unavailable');
        return safeHealth(await r.json());
      }, 5000);
      if (!snapshot) throw new Error('bad response');
      if (!dlg.isConnected) return;
      const metric = (n: number | null) => n === null ? '未知' : String(n);
      diagnostics.textContent = `版本 ${snapshot.version ?? '未知'} · 会话 ${metric(snapshot.sessions)} · 客户端 ${metric(snapshot.clients)} · 服务内存 ${snapshot.serverRssKiB === null ? '未知' : (snapshot.serverRssKiB/1024).toFixed(1)+' MiB'}`;
      note('checked'); saveReport.disabled=false;
    } catch {
      if (dlg.isConnected) { diagnostics.textContent='未能读取健康状态，请检查连接后重试。'; note('check_failed'); }
    } finally { reading=false; reload.disabled=false; }
  };
  const reload = button('刷新指标', () => { void refresh(); });
  const saveReport = button('预览诊断', () => {
    if (!snapshot) return;
    report.textContent=JSON.stringify({format:'nas-webterm.diagnostics',schema:1,server:snapshot,pageEvents:events.slice()}, null, 2);
    report.hidden=false; dlDiag.disabled=false;
  });
  const dlDiag = button('下载已预览的诊断', () => {
    if (report.hidden || !report.textContent) return;
    download('nas-webterm-diagnostics.json',JSON.parse(report.textContent));
  });
  dlDiag.disabled=true;
  const backup = button('导出显示设置', () => {
    try {
      download('nas-webterm-preferences.json',displayBackup(readPreferences(localStorage)));
      status.textContent='已导出当前保存的显示偏好。';
    } catch { status.textContent='浏览器不允许读取设置或下载文件。'; }
  });
  const file = make('input'); file.type='file'; file.accept='.json,application/json'; file.setAttribute('aria-label','选择显示设置备份');
  let candidate: Preferences | null = null, pendingFile=0;
  const apply = button('确认恢复预览项', () => {
    if (!candidate) return;
    try {
      restorePreferences(localStorage,candidate);
      status.textContent='显示设置已保存；下次打开页面生效。不需要重启服务。';
      candidate=null; apply.disabled=true; file.value='';
    } catch { status.textContent='未能保存设置，请检查浏览器存储权限。'; }
  });
  apply.disabled=true;
  file.onchange=async() => {
    const n=++pendingFile; candidate=null; apply.disabled=true;
    const f=file.files?.[0]; if (!f) { status.textContent='未选择文件。'; return; }
    try {
      if (f.size > MAX_FILE) throw new Error('oversize');
      const result=parseBackup(await f.text());
      if (n!==pendingFile || !dlg.isConnected) return;
      const pieces=[result.theme && '主题：'+(result.theme==='dark'?'深色':'浅色'),result.fontSize && '字号：'+result.fontSize].filter(Boolean);
      if (!pieces.length) {status.textContent='备份中没有已保存的显示偏好，不会更改设置。';return;}
      candidate=result; apply.disabled=false; status.textContent='待恢复 '+pieces.join('、')+'。仅点击确认后写入。';
    } catch { if (n===pendingFile) status.textContent='备份无效或过大（上限 4 KiB），未更改设置。'; }
  };
  const row=(...children: HTMLElement[])=>{const el=make('div'); el.className='wt-support-actions';el.append(...children);return el;};
  const close = button('关闭', () => dlg.close()); close.autofocus=true;
  dlg.append(row(title,close),make('h3','运行诊断'),make('p','仅含健康指标和本页最近 32 条状态事件，不读取或上传原始日志、终端内容、账户或 API 密钥。'),diagnostics,row(reload,saveReport,dlDiag),report,
    make('h3','显示设置迁移'),make('p','仅备份本浏览器保存的主题和字号，不含历史、快捷命令、账户权限、启动命令或模型配置。'),row(backup,file,apply),status);
  dlg.addEventListener('close',()=>{pendingFile++;dlg.remove();},{once:true});
  document.body.append(dlg); dlg.showModal(); note('opened'); void refresh();
}
