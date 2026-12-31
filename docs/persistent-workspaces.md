# 可选的 tmux 持久工作区

普通标签页使用应用自身的 PTY。网页断线后能重连到仍存活的 PTY；**应用停止或升级时会清理它**。
重要任务要跨应用重启保留，可连接一个独立 tmux 工作区。Web 端**只连接**，不安装 tmux、不创建后台服务、不会接管其他 tmux 客户端。

## 第一次使用

1. 管理员在系统里安装支持 `-N` 的 tmux（建议 3.3 或以上）；普通版及 AI 版均可使用。不使用这项功能无须安装依赖。客户端优先查 `/usr/bin/tmux`、`/bin/tmux`、`/usr/local/bin/tmux`；普通账户也可使用自己 `$HOME/.local/bin/tmux` 中本人拥有、不可被他人修改且无特殊权限的可执行文件。
2. **在独立 SSH 终端里，以安装向导选择的系统账户**启动工作区。不要在 nas-webterm 自己的普通标签里启动该 tmux 服务，否则它仍属于应用的进程并可能被回收。
   - 普通版：`TMUX_TMPDIR=/tmp setpriv --no-new-privs tmux -L nas-webterm new-session -d -s work`
   - AI 版：`TMUX_TMPDIR=/tmp setpriv --no-new-privs tmux -L nas-webterm-assistant new-session -d -s work`
   - 上例会在该用户的 `/tmp/tmux-<uid>/` 下建立专用套接字。用于创建的 `setpriv` 来自 util-linux。已有的 tmux 服务若未在同一权限约束下启动，不会因为新窗口设置了该选项就改变；应先保存工作并自行结束旧服务，再创建新服务。不要修改它的属主，也不要放宽目录权限或把套接字共享给别的账户。
3. 打开顶部新建标签页的菜单 → **连接持久工作区**。输入完整的工作区名（如 `work`），点 **连接工作区**。当前会话里的命令和 Shell 变量应与通过 SSH 查看的一致。
4. `Ctrl+B` 后按 `D` 可断开 tmux 返回当前标签的 Shell；直接关闭标签页也不会主动结束外部工作区。应用升级或重启后，重新按原名连接即可。不会自动猜测会话、重复运行原命令或强制断开其他客户端。若多个客户端同时连接，同一终端的输入和画面会共享。

## 管理与清理

在对应的 SSH 账户中用 `TMUX_TMPDIR=/tmp tmux -N -L nas-webterm list-sessions` 查看工作区。确认任务已结束后，用 `TMUX_TMPDIR=/tmp tmux -N -L nas-webterm kill-session -t '=work'` **只结束该工作区**。AI 版将两条命令中的 `nas-webterm` 换成 `nas-webterm-assistant`。卸载应用不会替你删除外部 tmux 会话；安装账户变化后，旧账户的工作区应由其本人清理。

## 安全与限制

* 只有与所选系统账户 UID 一致、不是符号链接、位于该账户私有目录的专用 Unix 套接字可连接。访问受限的系统路径时，所选账户必须能遍历应用安装目录并执行 app/server 内的程序；请勿为此放开应用数据或账户 home 的权限。还会验证套接字对端 UID、进程身份和权限：外部服务不得拥有本终端没有的组、能力或解除当前 no-new-privileges 的限制。无法从 /proc 验证则拒绝。服务地址和命令不能由工作区名称指定；名称限 1–48 位 ASCII 字母、数字、下划线或连字符，首位是字母或数字，按完整名称匹配。
* Web 登录身份并不等于 PTY 的系统账户。仅在安装者明确选择 root 的情况下使用 root 的工作区；普通账户不能通过本功能连接 root 的工作区。两个版本使用不同的套接字。
* 连接 tmux 时它是交互式前台程序，并非应用自己的顶层 Shell 提示符。AI 命令执行不应向工作区代输；请在独立普通终端中使用需要命令审批的任务。
* tmux 不提供额外隔离；能使用同一系统账户的管理员/终端拥有同一账户的权限。会话共用者可看到彼此输入和输出，谨慎在共享工作区输入敏感信息。
* 这不是进程快照：NAS 重启、tmux 服务/任务退出、操作系统清理登录会话或删除其运行目录时，无法保证恢复。升级只会保住外部 tmux 里已在运行的进程，不会恢复应用内的旧 PTY ID 或 AI 任务。
* 无 tmux、名称错误、套接字权限错误或旧版本不支持所需参数时，客户端显示错误并返回普通 Shell，不会改为登录其他账户、创建一个同名空 Shell 冒充原任务，也不会下载任何程序。
* 行为参考：[tmux 官方使用指南](https://github.com/tmux/tmux/wiki/Getting-Started)、[tmux(1) 选项和 attach-session 手册](https://man.openbsd.org/tmux.1)。
