# 终端和 AI 稳定性回归

## 如何本地验证

需要 Linux、Rust stable、Node.js 22+、npm，以及 Chromium（也可通过 `CHROME_BIN` 指定）、Python 3。不需要安装 FPK、访问 NAS 或配置真实模型密钥。

```bash
npm --prefix web ci
cargo test --locked --manifest-path rust/Cargo.toml
cargo test --locked --manifest-path rust/Cargo.toml --no-default-features
cargo build --locked --manifest-path rust/Cargo.toml
bash tools/verify-local-reliability.sh
```

集成脚本使用临时目录和回环端口，结束时清理测试进程。它验证全屏终端关闭网页后接回原会话、WebSocket 看似在线却收不到数据时接回原会话、终端退出前送达最后的输出、一次慢命令只进入 PTY 一次，以及 AI 流中断后重试和停止的状态。使用 Node.js 24 时，另可运行 `node --test tools/verify-ai-provider.ts`，用真实 Rust 服务和本地模拟接口检查消息格式、首字节前取消、错误处理和密钥保护。

服务器每 20 秒发一次浏览器能读取的心跳。前台页面长期收不到任何帧时尝试接回原 PTY，不会重发断线期间的键盘输入；旧版服务端未声明心跳时仍沿用原有重连行为。

普通平铺终端输出有有界滚动历史，不保证无限保留；全屏 TUI 使用备用屏幕，鼠标事件也可能由 TUI 自己接管。围绕这两种模式分别测试，不把它们混为一谈。

## 模型工具协议到真实 PTY

```bash
cargo build --locked --manifest-path rust/Cargo.toml
python3 tools/verify-agent-protocol.py rust/target/debug/nas-webterm
node --test tools/verify-agent-stream.mjs tools/verify-tool-filter.mjs
CHROME_BIN=chromium node tools/verify-agent-panel-fixture.mjs
```

停止命令的回归先确认实际前台子进程已进入 PTY 并安装信号处理，再发送 Stop，要求真实 SIGINT、Bash 重新提示及后续命令未执行，避免旧测试短 sleep 的自然结束竞争。Stop 是 Ctrl+C 请求，不保证忽略 SIGINT 的程序退出。

协议检查通过回环模拟接口、真实 Rust 服务、SSE、用户审批和独立 Bash PTY，分别覆盖 Chat Completions 和 Anthropic Messages 的原生工具事件及多轮回执。原生工具参数、调用 ID、退出状态和结果必须匹配；DeepSeek 的完整特殊文本封装可作为待审批提案，不完整或混杂的封装不会执行。普通代码块只作为文本展示；停止、跳过、网络重连或重复提案不应产生未授权的 PTY 写入。Anthropic 模式仅接受原生 `tool_use`，不执行正文中的伪工具标签。此测试的 fixture 不使用实际 API 账号或真实 NAS。CI 从提交中重跑这些检查，不承担打包或发布职责。

## Pi / OpenCode 真实终端界面

在 Linux 上用普通用户运行。先完成上面的依赖安装和 Rust 构建，再构建实际交付的 UI：

```bash
npm --prefix web run build -- --mode ai
# 以下 OpenCode 原生包适用于 x86‑64 Linux（glibc）；其他平台用对应的官方二进制。
cli_lab="$(mktemp -d)"
npm install --prefix "$cli_lab" --ignore-scripts --no-audit --no-fund \
  @earendil-works/pi-coding-agent@1.10.0 opencode-linux-x64@1.19.6
PI_CLI="$cli_lab/node_modules/.bin/pi" \
OPENCODE_CLI="$cli_lab/node_modules/opencode-linux-x64/bin/opencode" \
  node tools/verify-agent-cli-tui.mjs
```

可指定 `CHROME_BIN`；`TUI_SCREENSHOTS` 可将测试截图写到指定目录。普通版可改为 `--mode plain` 并配合对应的 `WT_BIN`；若前端另行输出，则指定 `WT_UI`。依赖检查可运行 `npm --prefix web audit`。测试走真实浏览器、WebSocket、Rust PTY 和原版 CLI，不走内置 AI 面板。Pi 禁用工具、扩展和 MCP；OpenCode 禁用外部插件并拒绝工具权限。它们使用临时 HOME、项目目录及本地文本回放服务，不需要账号、真实密钥或真实模型。测试结束会清理自己的临时会话和配置，不会安装或启动 NAS 上的任何东西。

检查启动画面、中文输入、长回复、出流时切换标签、全屏界面内滚轮上下翻阅、调整窗口、关掉网页后接回同一会话、退出 TUI 回到 shell，以及 Ctrl+C。全屏 Pi 和 OpenCode 的鼠标与滚动由 TUI 自己接管，与普通 shell 的滚屏历史是两回事。生产包曾在 OpenCode 查询终端模式（DECRQM）时触发 xterm.js 解析异常，表现为程序还在运行但网页画面不再更新。构建目标保留 ES2021 语法以避开该问题；日常回归脚本也会对生产包验证这组查询。参见 [xterm.js #5800](https://github.com/xtermjs/xterm.js/issues/5800)。

如果 NAS 上提示 `command not found`，先在 Web 终端里执行 `command -v pi` / `command -v opencode`。FPK 终端一般使用服务账号（通常是 root）及其 PATH，和个人 SSH / nvm 环境可能不同。必要时使用确切的可执行文件路径或明确设置该 shell 环境；不要把个人账号的凭据复制给服务账号。

## 滚轮、剪贴板与触屏回归（本分支）

备用屏下，xterm.js 不应在无滚轮鼠标协议时偷偷合成方向键；有协议时保留 TUI 的原生鼠标报告。Codex 内联模式使用正常回滚区，适用于希望沿历史滚动的场景。重连需要在截断回放前恢复丢失的鼠标跟踪／编码设置，再播放实际保留输出；后续指令仍然可以重置模式。

浏览器回归包括终端选区复制、无选区的真实 Ctrl+C 中断、剪贴板权限不足时显式对话框路径、粘贴目标会话不变及真实 PTY 字节。移动回归使用触屏 Chromium 模拟，在独立的临时 PTY 核对组合键、鼠标无关控制字节、IME 文本、会话切换和最后一行布局，并验证电脑和触屏设备均默认收起、底部状态栏开关、方向切换保持手动选择、组合键清除和终端尺寸恢复；真实手机输入法及 fnOS 网关仍需单独验收。

```bash
# 已构建普通版或 AI 版前端和对应 Rust 二进制；Playwright 使用已有 Chromium。
CHROME_BIN=chromium WT_UI="$PWD/app/ui" python3 tools/verify-mobile-keys.py
CHROME_BIN=chromium WT_UI="$PWD/app/ui" python3 tools/verify-clipboard-iframe.py
```

另可对已安装的真实 Codex CLI 执行独立的回环 Responses 流测试（不使用账号、真实 API 或工具调用），核对 UI 启动参数以及 85 行回复滚到首行、再回到底部。

```bash
CODEX_CLI="$(command -v codex)" CHROME_BIN=chromium \
WT_BIN="$PWD/rust/target/debug/nas-webterm" WT_UI="$PWD/app/ui" \
python3 tools/verify-codex-scroll.py
```

对支持鼠标的备用屏，`verify-reconnect-browser.mjs --wheel-fixture 1` 还会用超过回放上限的真实 PTY 输出，确认重连后上下滚轮都到达原前台程序。

## v1.3.6 可靠性新增回归

- verify-mobile-keys.py 同时覆盖活动标签 URI 握手同步、立即刷新保存顺序、右键菜单绑定原 PTY（包括菜单目标消失时的重启请求），以及延迟会话列表/AI 配置返回不夺取输入焦点。
- verify-terminal-exit.mjs 验证组合 DECSET、RIS 与重连状态；Rust 测试覆盖有界回放、客户端输出队列和每 PTY 输入待写字节预算（含正在写入的帧）。
- verify-agent-protocol.py 通过真实 HTTP/SSE 和 Bash PTY 回归无效长期记忆请求、旧任务写回与用户清空的竞争；Rust 测试验证多会话追加、UTF-8 容量及文件权限。
- AI 表单浏览器 fixture 覆盖设置读取/提交/关闭重开竞态以及连接测试超时；独立 Markdown 流式渲染测试、全量会话与生命周期测试纳入 CI。
- cargo test --locked --manifest-path rust/Cargo.toml --test gateway_lifecycle 验证真实 Linux Unix socket 监听、拒绝重复启动、异常退出恢复、管理员元数据及路径归属；必须在允许 AF_UNIX 的环境运行。正常构建自动运行普通/AI 版的安装/升级/启停真实进程回归（不连接实际 NAS）。

## v1.3.8 全流程功能回归

- 安装向导执行身份分离、真实 UID/GID/附加组和权限验证、故障时拒绝回退；同一应用的网关访问始终要求管理员身份。
- 真实 HTTP/WebSocket 网关来源检查；管理员头重复、非同源浏览器访问、错误账号绑定必须拒绝。
- tmux 外部工作区同账户附着与重启恢复（不跨 NAS 重启）、终端分屏及搜索、移动端组合键。
- Agent 只读策略、单击逐条审批、编辑绑定、策略变更和命令审计；双协议本地模拟与真实 PTY 测试。
- 隔离 Linux 上使用实际 v1.3.7 两个旧包，到候选 FPK 的升级回归；真实 fnOS 应用中心及证书签名需要独立验收。
- [长稳/性能与发行验收](qualification.md)：短 CI 冒烟、可选持续 24–72 小时脚本，不得将短测等同完整长稳验证。

## v1.3.7 可靠性新增回归

- `verify-mobile-keys.py` 注入首次会话 API 失败，并检查恢复顺序、活动标签、新建默认 Shell、空白 Shell 跳过启动命令、快捷键不泄漏至 PTY，以及长按关闭快捷键不会影响后续会话。
- `verify-terminal-exit.mjs` 核对真实 `stty` 尺寸与重连、局部尺寸调整、退出状态；Rust 额外验证关闭开始后禁止新会话发布并回收在途 PTY；`verify-cleanup.mjs` 用真实进程验证前后台及脱离会话的带标记作业、清除环境但仍在同会话的作业、自然退出 Shell 残留作业，以及邻居会话保留。开发环境需 Linux 5.1+、可读 `/proc` 与 `pidfd_send_signal`。
- `verify-ai-provider.ts` 覆盖多行、CR/LF、BOM、截断及有界 SSE，独立模拟持久化故障并验证历史删除/清空的真实 HTTP 结果。`verify-agent-panel-fixture.mjs` 和 `agent-transport.test.ts` 覆盖半断线头/体超时、按原请求续接、跨聊天的清空/删除回执、短时授权生命周期以及重复 DOM 写入。
- `verify-startup-config.sh` 验证原值重试、应用失败恢复旧设置、并发写入与卸载临时文件清除；`verify-package-lifecycle.sh` 检查健康服务保存原值仍保持 PID/socket。
- 双架构打包 CI 追加固定 SHA-256 的 v1.3.6 正式 FPK 到新 FPK 迁移门禁。`bash tools/verify-fpk-upgrade.sh <已校验同版旧 FPK> <已校验候选 FPK>` 仅在普通用户、隔离 Linux、允许 Unix socket 的环境运行。它会执行安装包内的回调和二进制，验证实际版本、前端资源、旧 PTY 退出、新建 PTY、配置和 AI 数据、重复回调及停止；不是飞牛应用中心验收。

## 安装包校验

本机生成的 FPK 可用 `bash tools/verify-fpk-regression.sh dist/nas-webterm-1.3.9.fpk x86_64`，同时确认完好包通过、损坏校验和或缺入口页面的副本被拒绝。构建脚本验证通过后才替换 `dist/` 里对应版本的 FPK 和 SHA-256 文件。显式传 `--no-test` 只跳过运行类冒烟，不跳过静态校验；这样的包仍需在支持 Unix socket 的环境验证启动，不应直接视为 NAS 实机验收。

## 覆盖范围

- Chromium：终端输出超过滚动历史上限，标签页隐藏以后继续输出再回来上翻，缩到很窄后恢复，跨块 UTF-8/控制序列、Shift+F3 与同字节的光标应答分别处理，以及全屏界面重连。最后一行的几何回归覆盖桌面、窄屏、多个像素比和大字号；普通版可对回环测试服务运行 `node tools/verify-terminal-bottom.mjs <URL> plain`。可在启动回环测试服务后给 `tools/verify-reconnect-browser.mjs` 加 `--alt 1047`，另外覆盖 DEC 1047 备用屏模式。
- Rust 回放：重复切入备用屏幕时保留首次入口；无人连接时裁掉旧输出，也释放超出的缓冲容量。
- AI 面板：流式思考、长 Markdown、命令卡在实时及历史状态展开和折叠；手动向上读时不跟随，回底后恢复跟随。
- AI 模型与任务：DeepSeek Flash 的 `low`、`high`、`max` 和关闭思考；通用模型不会收到 DeepSeek 专属开关；慢命令、停止、丢失首个响应、断线回放和过期任务。
- 构建：普通版和 AI 版均做 TypeScript 检查、Vite 构建与本地网关前缀加载；普通版不打包 AI 页面和驱动。
- 本轮并未验证真实模型服务、实际 fnOS 安装和多日挂起。云端无法进行 Unix socket 冒烟，因此回环 HTTP/WS 结果不代替安装包实机验收。

参考：[xterm.js 6.0.0 发布说明](https://github.com/xtermjs/xterm.js/releases/tag/6.0.0)、[xterm.js 流量控制](https://xtermjs.org/docs/guides/flowcontrol/)、[DeepSeek 思考模式](https://api-docs.deepseek.com/zh-cn/guides/thinking_mode/)。

### v1.3.11 追加浏览器回归

- 模拟飞牛宿主尺寸变化、桌面模式、真实缩放和 WebGL 上下文丢失，检查同一 PTY 与终端末行；不代表实体飞牛 App 的验收。
- 手机 AI 三档面板（半屏、全屏、收起）、触摸拖动、键盘与无障碍按钮，保留草稿与任务、审批状态。
- 深浅色和跟随系统主题、窄屏底栏路径截断及完整详情、默认键栏收起。
- 实时和历史思考表格的两层折叠、状态与滚动位置。
