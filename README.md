<img src="ICON_256.PNG" alt="" width="48" height="48">

# Nas终端 · fnOS

在飞牛桌面里打开 Bash：一个标签页查看磁盘，另一个跟踪日志，刷新网页还能接回原来的 Shell。不需要在客户端安装 SSH 工具，也不必给终端单独开放 TCP 端口。

**只想敲命令，装普通版；希望模型帮忙读输出、提议下一步，装 AI 版。** AI 版不会把聊天框里的代码直接送进终端：你先看到命令，确认之后它才执行。

[下载已发布的 FPK](https://github.com/Xinghe-0203/nas-webterm/releases/latest) · [使用教程](docs/使用教程.md) · [报告问题](https://github.com/Xinghe-0203/nas-webterm/issues)

[![左侧是终端，右侧是 AI 对话和命令卡](docs/screenshots/ai-panel.png)](docs/screenshots/ai-panel.png)

*实际运行截图：Linux 浏览器中的终端与 AI 面板，左侧是真实 Bash 的只读命令输出，右侧为本地模拟模型回复。并非飞牛实机或真实模型 API 验收。点击可放大。*

## 选包与安装

需要 **fnOS 1.1.3100 或更新版本**及飞牛管理员账号。默认构建是双架构包，同一个 FPK 适用于 x86_64 和 ARM64；自行指定单架构构建时除外。

| 你需要什么 | 安装包 | 安装后的桌面图标 |
| --- | --- | --- |
| 多标签终端、搜索输出、断线接回；不需要模型服务 | `nas-webterm-<版本>.fpk` | Nas终端 |
| 全部终端功能，另加模型设置、逐条命令审批、聊天历史 | `nas-webterm-ai-<版本>.fpk` | Nas终端 AI |

1. 在 [Releases](https://github.com/Xinghe-0203/nas-webterm/releases) 展开 **Assets**，下载所选 FPK 和对应的 `.sha256`，不要下载 *Source code*。核对 SHA-256 后，以管理员身份进入飞牛桌面。
2. 打开 **应用中心 → 我的应用 → 手动安装**，选择 FPK。先在「选择终端账户」页面选择执行身份，再设置 Shell 和起始目录。普通账户推荐使用默认登录 Shell（@login）和自身主目录（~）。
3. 打开桌面图标，在终端输入 `id` 与 `pwd` 核实实际 Linux 身份和目录。点左上角的 **＋** 打开另一个独立的 Shell。

普通版和 AI 版可以并存，各自保存设置。要升级原应用，请选**相同版本类型**的包，先结束重要任务再安装。本文介绍的是当前源码；发行版以附件及其版本说明为准，工作流构建包不等于已发布的正式版。

> [!IMPORTANT]
> 飞牛桌面登录与终端执行身份是两个不同的权限边界。生产版始终校验飞牛管理员标记，并使用私有 Unix socket，不能通过关闭校验或网页参数切换账户。开发模式仅接受本机回环 IP 或 localhost；不要通过反向代理暴露到公网。

### 遇到安装失败？

v1.3.8 已发现两项安装风险：安装前脚本依赖尚未提交的向导参数，以及发布归档中的程序文件所有权与新版可信启动检查不一致。请使用修复后的 v1.3.9 或更新版本，保留原有设置与备份，不要通过降低文件权限限制或关闭管理员校验绕过。

若应用中心仍报告失败，请记录 fnOS 版本、架构、普通版/AI 版、全新安装/升级、安装失败所处步骤及应用中心显示的错误。不要上传 API Key、配置文件原文或终端命令历史。更多信息见 [安装排错](docs/terminal-accounts.md#安装故障)；现有正常运行的安装不必卸载。

### 安装向导：选用哪个账户？

| 选择 | 行为 |
| --- | --- |
| **已有普通 Linux 账户（推荐）** | 输入本机已有、可登录的普通用户名；所有 PTY 与 AI 执行使用该账户的 UID、GID、附加组和 HOME。不会创建用户、获取或保存密码。 |
| **管理员 root** | 必须额外输入大写 `ROOT` 确认。适合确实需要系统级管理操作的场景，所有终端命令有整机权限。 |

网关仍只向管理员提供应用入口。账户绑定存储用户名和固定 UID；账户不存在、UID 变化或切换失败时拒绝启动，绝不回退至 root。需要变更身份时，使用飞牛应用中心的应用设置并先结束重要任务，服务会重启。旧版合法安装升级会保留原执行身份（之前的飞牛安装通常为 root），可主动改用普通账户。

具体安装、切换与排错参见 [终端账户教程](docs/terminal-accounts.md)。

普通账户遵循 Linux 自身的访问权限，并禁止通过 setuid/文件能力直接提权；这不是容器或完整沙箱。例如拥有 Docker 等高权限服务的访问权，仍可能等效于管理员。不要为普通账户配置无需权限审查的特权组或服务。

## 诊断与设置备份

新建旁的 ▾ →「诊断与设置备份」可预览并导出脱敏运行指标及浏览器显示偏好。管理员可通过单独的本地工具备份两项数值会话限额（不会覆盖账户、AI Key、启动命令或历史）。详见 [诊断、长稳测试与发行验收](docs/qualification.md)。

## 日常使用：怎样离开而不结束任务？

**v1.3.7 稳定性改进：** 首次会话列表请求失败后会重新完成恢复；切换标签不再向原终端发送误触的快捷键，长按关闭快捷键不会连关其他会话。选择「空白 Shell」会跳过管理员设置的默认启动命令。AI 半断线会按原任务续接，聊天记录清理失败会提示核实，而不会误停之后开始的聊天。设置原值重复保存不会主动重启健康服务；新设置无法启动时会恢复原设置文件，但**不能恢复已退出的 Shell**。

刷新页面会尽可能恢复原活动标签及有服务端 ID 的标签顺序；后台初始化不应打断正在输入的 AI 草稿。

| 你的操作 | 会发生什么 |
| --- | --- |
| 刷新网页、关闭浏览器页面，或暂时断网 | 只要后台服务和 Shell 还在运行，重新打开应用即可接回原会话。浏览器会回放近期输出，不会重发掉线时按过的键。 |
| 关闭**应用内的终端标签页** | 结束对应会话及其进程，不是隐藏窗口。标签页会在其他连接到同一应用的管理员之间同步；右键菜单仅操作打开菜单时的原会话，不会因其他标签关闭而误触邻页。 |
| 重启应用、升级或重启 NAS | 普通 Shell 不保留。独立预建的 tmux 工作区可在同账户下再次连接；NAS 重启不能恢复其中的进程。 |

### 需要跨应用升级保留任务？

可选使用「连接持久工作区」。先安装 tmux，并在独立 SSH 终端中以**安装时选择的同一 Linux 账户**创建工作区，例如普通版：

```bash
TMUX_TMPDIR=/tmp setpriv --no-new-privs tmux -L nas-webterm new-session -d -s work
```

AI 版使用独立服务名 `nas-webterm-assistant`。在网页的新建标签菜单选择连接工作区、填写 `work`。网页只附着到同账户已存在的私有 tmux socket，不创建后台服务或自动复用不同账户的任务；关标签或重启应用只会结束本应用的客户端。任务本身由创建它的账户管理，重启 NAS 后不保留；外部工作区必须与当前账户及权限约束兼容；不建议在附着的 tmux 界面内运行 AI 自动执行任务。详见 [持久工作区](docs/persistent-workspaces.md)。

每个 PTY 的待写输入有 4 MiB 总字节预算；前台长期不读取时会给出限流提示，避免堆积大段粘贴占满内存。

默认最多 32 个会话。正在运行的会话即使断线也能重新连接；名额已满时，新建请求会提示上限（HTTP 429），不会挤掉旧任务。请先关闭不需要的会话再新建。默认只自动清理已退出且无人连接的会话，以及创建超过 5 分钟仍从未连接的会话。可在应用设置中另设空闲回收时间、会话上限和新标签页的起始目录。

[![深色主题的终端窗口](docs/screenshots/ui-dark.png)](docs/screenshots/ui-dark.png)

**新建旁的 ▾ → 终端工作台**：分组、本机别名、分屏、命令收藏草稿和可自定义的常用快捷键；命令收藏不会自动执行。详见 [工作台教程](docs/terminal-workbench.md)。

[![真实双终端分屏](docs/screenshots/terminal-split.png)](docs/screenshots/terminal-split.png)

*隔离 Linux 上的两条真实 Bash 会话；展示会话别名、分屏、示例日志与系统信息。*

**查输出**：点放大镜或按 `Ctrl+Shift+F`，用 `Enter` / `Shift+Enter` 找下一处 / 上一处。**看全屏程序**：Vim、htop 等使用独立的备用屏幕；如果程序接管了鼠标，翻页由该程序控制，并非浏览器滚动历史。Pi、OpenCode 等 CLI 需自行安装，**不是** FPK 内置的 AI 助手。

**Codex 滚轮**：在「＋」旁的下拉菜单选择「Codex（可滚动历史）」打开独立标签页，或在 shell 里用 `codex --no-alt-screen` 启动（需自行安装 Codex CLI），让对话输出进入普通终端回滚区；要接着上次的对话可用 `codex --no-alt-screen resume --last`。如果保留全屏模式，支持鼠标的界面由程序自己滚动；未接管滚轮的界面不会再把滚轮误当成上下键、翻出旧提示词。备用屏没有普通回滚区，无法从浏览器找回程序未保留的行；这时请用程序自己的历史视图或翻页键。只有确实需要方向键导航时才按住 `Alt` 滚动。

**AI 助手（AI 版）：** 手机以半屏底部面板打开，拖动顶部把手或使用半屏/全屏按钮切换大小，也可向下收起；桌面保留可拖动悬浮窗。默认打开新对话，旧对话可从聊天记录主动续聊。思考过程按用户消息归为一张表，默认收起；展开后可逐轮查看记录、耗时和状态，不会顶走正在阅读的回答。

<details>
<summary>查看手机半屏 AI 助手和逐轮思考表格（实际构建、受控本地测试数据）</summary>

<img src="docs/screenshots/mobile-ai-sheet.png" width="280" alt="手机半屏 AI 助手" /> <img src="docs/screenshots/mobile-ai-thinking-table.png" width="280" alt="逐轮思考表格" />

</details>

**触屏快捷键：** 手机和电脑上均默认收起可横向滑动的键栏；点击底部状态栏「键栏」图标可随时展开或收起（刷新后仍默认收起）。键栏包含 Ctrl+C（中断）、Esc、Tab、Ctrl/Shift/Alt 组合、方向键与翻页键。组合键仅作用一次，切换标签自动清除。工具栏不覆盖终端最后一行；手机切换飞牛桌面模式会重新适配窗口尺寸。复制粘贴请使用顶部「终端剪贴板」。

<details>
<summary>查看浅色主题和常用快捷键</summary>

[![同一终端的浅色主题](docs/screenshots/ui-light.png)](docs/screenshots/ui-light.png)

| 操作 | 快捷键 |
| --- | --- |
| 新建 / 结束会话 | `Ctrl+Shift+T` / `Ctrl+Shift+W` |
| 切换到下一 / 上一标签 | `Ctrl+Tab` / `Ctrl+Shift+Tab` |
| 复制终端选区 | `Ctrl+C`（没有选区时仍是中断前台程序），也支持 `Ctrl+Shift+C` |
| 无法拖选或快捷键打开开发者工具 | 点顶部「终端剪贴板」，在当前屏幕的纯文本中选取片段后复制。手机可长按系统复制；TUI 接管鼠标时也可试 `Shift` + 拖选。 |
| 粘贴 | `Ctrl+V`；浏览器允许读取剪贴板时也可 `Ctrl+Shift+V`。手机或 HTTP 环境可点「终端剪贴板」，手动粘贴并核对后发送。 |
| 展开 AI 面板 / 打开 AI 设置 | `Ctrl+Alt+K` / `Ctrl+Alt+A`（仅 AI 版） |

浏览器拦截组合键时，请用对应的工具栏或标签页按钮。右下角「快捷键」可查看完整列表。

</details>

## AI 助手：从接入模型到第一条命令

**执行安全**：开启「只读」后，后端不允许模型提交终端命令；不会阻止你亲自敲命令。所有 Agent 命令均需逐条确认；每条只需点击一次「确认执行」，root 或高风险命令会额外显示警告并在后台校验短时授权，确认与本次任务、步骤和实际命令文本绑定。审计仅保存任务、步骤、状态与退出码等元数据，不包含命令或密钥；历史聊天仍由你独立管理。规则分类不是沙箱。详见 [AI 执行与审计](docs/AI执行与审计.md)。

**1. 配置。** 打开 **Nas终端 AI**，按 `Ctrl+Alt+A`，打开「启用 AI 助手」。填写 NAS 能访问的接口地址、该接口的 API Key，以及服务商给出的模型 ID。**按接口类型选协议，不按模型名字猜。**

| 服务商给你的接口 | 设置里选什么 | 地址示例 |
| --- | --- | --- |
| OpenAI 兼容的 Chat Completions | OpenAI Chat Completions | `https://api.deepseek.com` |
| 原生 Anthropic Messages | Anthropic Messages | `https://api.anthropic.com` |

[![AI 设置：已选择 Anthropic Messages 原生接口](docs/screenshots/ai-settings-anthropic.png)](docs/screenshots/ai-settings-anthropic.png)

DeepSeek Flash 支持关闭思考或选低、高、最大档。Anthropic Messages 则使用服务商默认思考设置，不会发送 DeepSeek 专用参数。

**2. 测试并保存。** 点击「测试连接」。这会发出一次模型请求，**不等于工具调用已经验证**。若 Anthropic 返回「达到回复长度限制」或「未返回可见正文」，说明收到了完整响应，但还没拿到可用正文；不要据此认定密钥错了。切换协议或服务地址时需重新填写 API Key。

**3. 在面板里试一次只读操作。** 先让当前 Bash 回到空闲提示符，点右下角圆点，在 **AI 输入框**问「当前目录下哪个文件系统挂载在这里？请用 `df -h .` 查看」。核对命令卡里的完整命令与当前目录，再选择**执行**或**跳过**。执行必须回到发起任务时的终端标签页。执行后展开命令卡看实际输出，再看模型解释；如果没有出现命令卡，它可能只是给出了文字建议。

[![执行前的命令审批卡，可查看具体命令再决定是否执行](docs/screenshots/ai-approval-current.png)](docs/screenshots/ai-approval-current.png)

- 普通 Markdown 代码示例、损坏或歧义的工具调用不会执行。原生工具调用也需要确认，助手不会为了执行下一步而抢占前台程序。
- 不要把断流、网页断线或几秒没有新输出当成「命令已经结束」。短暂断线后先回到原任务查看回执，不要重复提交。AI 任务的重连宽限期为 120 秒，与终端的空闲回收设置不同。
- **历史与记忆：**点面板顶部的时钟可打开过往对话、继续提问或删除记录。「上下文与记忆」里的长期记忆可单独查看、编辑或关闭；它不同于聊天记录。设置界面读取完整记忆；无效或超限保存不会清空旧记录。手动编辑/清空会使已发出的旧模型记忆写回失效，防止清空后复活；多会话的自动追加串行写入。不同管理员同时手动编辑仍以最后一次成功保存为准。
- **数据去向：**提问、助手执行命令后的输出会发给所选模型服务。最近的终端上下文可在设置中关闭；关闭它不等于隐藏助手所执行命令的输出。API Key 保存在 NAS 的 `ai.json`（权限 `0600`，不是加密保险库），设置页只回显脱敏值。不要在公开日志或 Issue 中贴出密钥、聊天记录或敏感命令。

## 遇到问题

| 现象 | 先检查什么 |
| --- | --- |
| 入口提示 403，或桌面没有图标 | 确认用管理员账号从飞牛桌面进入；不要先关闭管理员校验。 |
| 升级后打开是 404 | 在应用中心停止再启动该应用，随后从桌面图标重新进入。 |
| 可以聊天却不运行命令 | 确认服务商和模型支持所选协议的原生工具调用，且目标是空闲的 Bash。看到裸露的 DSML 标签时不要直接复制运行。 |
| 标签页过多，或无法新建 | 检查有哪些已完成工作的会话，核对后关闭。停止应用会影响所有会话。 |

更详细的操作见[使用教程](docs/使用教程.md)。报告问题时请注明 fnOS 版本、CPU 架构、普通版或 AI 版、安装包来源，并附上脱敏后的复现步骤。

## 开发与构建

<details>
<summary>架构、构建 FPK、运行回归和上游项目</summary>

浏览器端用 [TypeScript](https://www.typescriptlang.org/) 和 [xterm.js](https://xtermjs.org/) 渲染终端；键盘输入通过 WebSocket 交给 Rust 服务管理的 Linux PTY。安装版由飞牛网关通过 Unix socket 访问后端。AI 版额外处理模型事件、命令审批和工具回执。普通版在构建时移除 AI 前端，并以 `--no-default-features` 编译后端。

Linux 开发服务需要 Linux 5.1+、可读的 `/proc` 及允许 `pidfd_send_signal` 的运行环境；无法安全绑定进程身份时明确拒绝新建 PTY，不回退到可能误杀其他进程的裸 PID 清理。终端不是 cgroup 隔离沙箱，脱离原会话并清除继承标记的进程不能保证全部清理。

在 Linux / WSL 上准备 Rust stable、Node.js 22+（回归推荐 24）、npm、Python 3、C 工具链和 binutils。x86_64 上生成双架构包还需要 ARM64 交叉链接器和对应 Rust 目标。构建器会检查二进制的最高 glibc 依赖不超过 **2.34**。

```bash
git clone https://github.com/Xinghe-0203/nas-webterm.git
cd nas-webterm
bash build.sh                       # 普通版 + AI 版，各包含两个架构
(cd dist && sha256sum -c *.fpk.sha256)
```

仅构建单个变体可用 `bash build.sh --variant ai`。验证某个双架构包时，运行 `bash tools/verify-fpk.sh dist/<实际文件名>.fpk both`。构建工具使用飞牛的 `fnpack`；FPK 面向飞牛应用中心，不是通用 Linux 安装包。

引入模型适配或终端改动时，按[终端和 AI 稳定性回归](docs/terminal-ai-regression.md)运行浏览器、真实 Bash PTY 和本地模拟模型测试。[回归工作流](.github/workflows/ai-regression.yml)与[双架构 FPK 构建工作流](.github/workflows/build-fpk.yml)用于自动测试和生成候选安装包，绿灯不替代飞牛实机安装或真实模型验收。候选构建可到 [Actions](https://github.com/Xinghe-0203/nas-webterm/actions/workflows/build-fpk.yml) 查看，正式发布仍以 Releases 为准。

**代码入口：**[Rust 服务](rust/src/) · [终端与面板](web/src/) · [生命周期](cmd/) · [安装向导](wizard/) · [构建脚本](build.sh)

**上游与协议：**[axum](https://github.com/tokio-rs/axum) · [Tokio](https://tokio.rs/) · [xterm.js](https://github.com/xtermjs/xterm.js) · [Vite](https://vite.dev/) · [DeepSeek 工具调用](https://api-docs.deepseek.com/guides/tool_calls/) · [Anthropic 工具调用](https://platform.claude.com/docs/en/agents-and-tools/tool-use/handle-tool-calls)

</details>

[MIT 许可证](LICENSE) · [Xinghe-0203](https://github.com/Xinghe-0203)
