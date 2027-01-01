import { apiFetch as fetch } from './browser-proof';
import './persistent-workspace.css';
import { withRequestTimeout } from './requestTimeout';

/** Names are sent as inert ASCII words to the new shell, not arbitrary commands.
 * The CLI independently validates and uses direct argv + an exact tmux target. */
export function workspaceCommand(name: string): string | null {
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,47}$/.test(name) || /[\r\n]/.test(name)) return null;
  // Do not exec: the shell stays the PTY session leader while tmux is foreground.
  return '"$NAS_WEBTERM_BIN" --attach-workspace ' + name;
}

/** This dialog never creates a background server or executes its SSH example. */
export function openPersistentWorkspace(openTab: (cmd: string) => unknown, base: string): void {
  if (document.getElementById('workspace-dialog')) return;
  const dialog = document.createElement('dialog');
  dialog.id = 'workspace-dialog';
  dialog.className = 'modal';
  dialog.setAttribute('aria-labelledby', 'workspace-title');
  dialog.innerHTML = `<form class="modal-card workspace-card">
    <div class="modal-head"><h2 id="workspace-title">连接持久工作区</h2>
    <button type="button" data-close class="wt-btn square" aria-label="关闭">×</button></div>
    <p class="modal-sub">连接当前系统账户已在 tmux 中运行的任务。关闭标签页只断开连接，不会结束工作区。</p>
    <label for="workspace-name">工作区名称</label>
    <input id="workspace-name" maxlength="48" required autocomplete="off" autocapitalize="none" spellcheck="false" value="work" aria-describedby="workspace-hint">
    <small id="workspace-hint">1–48 位英文字母、数字、下划线或连字符；以字母或数字开头。</small>
    <details><summary>首次使用：怎样准备工作区？</summary><p>需已安装 tmux。请在独立的 SSH 终端中，以安装时选定的同一系统账户执行：</p><code data-example></code>
    <p>不要在此应用内创建服务。应用停止或升级后可按原名重新连接，NAS 重启则不能恢复进程。外部工作区须由该账户自行关闭。需 AI 代执行时请另开普通终端。</p><p>若终端提示 Permission denied（权限不足），可能是所选账户无法访问安装目录下的程序。普通终端仍可使用；不要为此开放应用数据或个人目录权限。</p></details>
    <p data-info role="status" aria-live="polite"></p>
    <div class="workspace-actions"><button type="button" data-close class="wt-btn">取消</button>
    <button type="submit" class="wt-btn primary" disabled>连接工作区</button></div></form>`;
  document.body.append(dialog);
  const input = dialog.querySelector<HTMLInputElement>('#workspace-name')!;
  const submit = dialog.querySelector<HTMLButtonElement>('[type=submit]')!;
  const info = dialog.querySelector<HTMLElement>('[data-info]')!;
  const example = dialog.querySelector<HTMLElement>('[data-example]')!;
  let socket: 'nas-webterm' | 'nas-webterm-assistant' | null = null;
  const render = () => {
    const command = workspaceCommand(input.value);
    submit.disabled = !socket || !command;
    if (socket) {
      info.textContent = command ? '' : '名称格式不正确，尚未连接。';
      example.textContent = command ? `TMUX_TMPDIR=/tmp setpriv --no-new-privs tmux -L ${socket} new-session -d -s ${input.value}` : '请先输入有效名称。';
    }
  };
  for (const close of dialog.querySelectorAll('[data-close]')) close.addEventListener('click', () => dialog.close());
  dialog.addEventListener('close', () => dialog.remove(), { once: true });
  input.addEventListener('input', render);
  dialog.querySelector('form')!.addEventListener('submit', event => {
    event.preventDefault();
    const command = workspaceCommand(input.value);
    if (!socket || !command || submit.disabled) return;
    submit.disabled = true;
    dialog.close();
    openTab(command);
  });
  dialog.showModal();
  input.focus();
  input.select();
  info.textContent = '正在读取此版本的工作区设置…';
  void withRequestTimeout(async signal => {
    const res = await fetch(`${base.replace(/\/$/, '')}/api/config`, { signal, cache: 'no-store' });
    if (!res.ok) throw new Error();
    const data = (await res.json())?.data;
    if (data?.executionProfile === 'store' || data?.workspaceAttach === false) throw new Error();
    const label: unknown = data?.workspaceSocket;
    if (label !== 'nas-webterm' && label !== 'nas-webterm-assistant') throw new Error();
    if (!dialog.open) return;
    socket = label;
    render();
  }, 6000).catch(() => {
    if (dialog.open) info.textContent = '未能读取工作区设置，请确认应用已升级并重新打开。未启动会话。';
  });
}
