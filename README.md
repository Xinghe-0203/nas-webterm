<p align="center">
  <img src="ICON_256.PNG" width="80" height="80" alt="">
</p>

<h1 align="center">Web 终端 · fnOS</h1>

<p align="center">
  在飞牛桌面打开多标签终端，切换设备后接回会话。AI 版还可以在当前终端运行命令、分析输出。
</p>

<p align="center">
  <a href="#安装与升级"><strong>下载安装</strong></a> ·
  <a href="#终端使用">终端使用</a> ·
  <a href="#ai-助手">AI 助手</a> ·
  <a href="#常见问题">常见问题</a> ·
  <a href="#开发与构建">开发与构建</a>
</p>

![Web 终端 AI 版在左侧运行 df -h，右侧按分区汇总磁盘使用率](docs/screenshots/ai-panel.png)

<p align="center"><sub>v1.3.2 · AI 版演示 · 磁盘数据和模型回复均为示例</sub></p>

## 安装与升级

适用于 **fnOS 1.1.3100 及以上版本**。每个安装包都包含 x86_64 和 ARM64 两种架构，按功能选一个即可。

源码版本以 `manifest` 为准；可安装的版本请以 [GitHub 最新发行版](https://github.com/Xinghe-0203/nas-webterm/releases/latest) 的附件为准。合并源码不会自动发布安装包。

| 版本 | 适合的场景 | 在发行版附件中查找 |
| --- | --- | --- |
| **普通版** | 只用终端。安装包不包含 AI 模块 | `nas-webterm-<版本>.fpk` |
| **AI 版** | 在终端旁提问、执行命令、查看历史对话 | `nas-webterm-ai-<版本>.fpk` |

> [!IMPORTANT]
> 终端以 **root** 身份运行。请用 fnOS 管理员账号登录，并保持「严格校验管理员身份」开启。应用通过飞牛统一网关访问，安装版无需额外开放 TCP 端口。

1. 从发行版下载对应的 `.fpk` 和同名 `.sha256` 文件，校验后在飞牛桌面打开 **应用中心 → 我的应用 → 手动安装**。
2. 选择安装包，按向导完成安装。首次使用可保留默认设置。
3. 点击桌面的 **Web 终端** 或 **Web 终端 AI**，输入 `pwd` 查看当前工作目录。

**升级时**，先保存工作并等待重要任务结束，再用同一版本类型的安装包覆盖安装。普通版和 AI 版可以同时安装，安装另一个版本会新增应用。

[查看最新发布](https://github.com/Xinghe-0203/nas-webterm/releases/latest) · [版本记录](https://github.com/Xinghe-0203/nas-webterm/releases) · [使用教程](docs/使用教程.md)

## 终端使用

| 深色主题 | 浅色主题 |
| :---: | :---: |
| [![深色终端中的彩色目录列表](docs/screenshots/ui-dark.png)](docs/screenshots/ui-dark.png) | [![浅色终端中的彩色目录列表](docs/screenshots/ui-light.png)](docs/screenshots/ui-light.png) |

- **新建会话**　点击左上角的 `+`，每个标签页都有独立的 Shell。点击底栏的 Shell 名称和终端尺寸可查看会话详情。
- **查找输出**　点击放大镜或按 `Ctrl+Shift+F`。用 `Enter` 和 `Shift+Enter` 跳转，按 `Esc` 退出。终端里的 HTTP 和 HTTPS 链接可直接打开。
- **调整显示**　右上角可切换深浅主题，支持全屏的浏览器还会显示全屏按钮。终端支持真彩色、Nerd Font 图标和 Vim、htop 等全屏程序。

### 怎样让任务在后台继续运行？

直接关闭浏览器页面即可。默认设置下，只要应用仍在运行，重新打开就能接回会话并回看近期输出。启用空闲回收后，无人连接的会话会在设定时间后结束。

**点击终端标签页的关闭按钮会结束该会话及其进程。** 标签栏会同步同一应用的其他设备和管理员会话，关闭前请核对目标。

<details>
<summary><strong>常用快捷键与帮助截图</strong></summary>

| 操作 | 快捷键 |
| --- | --- |
| 新建 / 关闭当前标签页 | `Ctrl+Shift+T` / `Ctrl+Shift+W` |
| 下一个 / 上一个标签页 | `Ctrl+Tab` / `Ctrl+Shift+Tab` |
| 跳到第 1 至 9 个标签页 | `Alt+Shift+1` 至 `Alt+Shift+9` |
| 复制选中内容 / 粘贴 | `Ctrl+Shift+C` / `Ctrl+Shift+V` |
| 放大 / 缩小 / 重置字号 | `Ctrl++` / `Ctrl+-` / `Ctrl+0` |
| 展开或收起 AI 面板 / 打开 AI 设置 | `Ctrl+Alt+K` / `Ctrl+Alt+A` |

部分组合键会被浏览器拦截。可以使用工具栏按钮，或点击右下角的「快捷键」查看帮助。

![终端快捷键与帮助窗口](docs/screenshots/ui-help.png)

</details>

## AI 助手

仅 AI 版提供。需要 NAS 可以访问的模型服务，支持 OpenAI Chat Completions 和 Anthropic Messages 两种接口协议。

> [!WARNING]
> AI 可以操作当前终端，而 fnOS 安装版终端默认以 root 身份运行。每条 AI 命令必须经用户确认后才执行；请核对完整命令、目标会话及实际工作目录。模型的普通文本、Markdown 代码示例或不完整工具调用不能直接当作已授权命令。

1. 点击底栏右侧的黑白圆点，选择 **打开设置**，或按 `Ctrl+Alt+A`。
2. 开启 **启用 AI 助手**，按服务商提供的 API 选择接口协议，填写接口地址、API Key 和模型名。已有设置默认保留 OpenAI Chat Completions；切换协议或接口地址时重新填写该接口的 Key，避免把旧密钥交给不同接口。除本机隔离测试外，推荐使用 HTTPS 接口。

   | 协议 | 官方地址示例 | 模型与工具调用 |
   | --- | --- | --- |
   | OpenAI Chat Completions | `https://api.deepseek.com` | 如 `deepseek-flash`；使用 `tools`、`tool_calls`、`tool_call_id` |
   | Anthropic Messages | `https://api.anthropic.com` | 填写服务商实际提供的 Claude 模型 ID；原生 `tool_use`、`tool_result` |
3. 点击 **测试连接**，成功后保存。想更换模型时，点击输入框下方的模型名即可回到设置。

<details>
<summary><strong>查看 AI 设置截图与数据说明</strong></summary>

![AI 设置中的接口地址、API Key、模型、生成参数和上下文选项](docs/screenshots/ai-settings.png)

截图使用本地演示服务，请填写自己的接口地址和模型名。

- **终端上下文**　默认会把最近的终端输出作为上下文。可在「上下文与记忆」中关闭。助手执行命令后，仍会将命令输出发给模型分析。
- **长期记忆**　可在同一位置查看、编辑或关闭。聊天记录和长期记忆保存在 NAS 上。
- **API Key**　服务端将密钥保存在权限为 `0600` 的 `ai.json` 中。设置页只回显脱敏值，留空保存会保留已有密钥。

</details>

### 试一次磁盘检查

在 **AI 面板**里输入「帮我查看磁盘使用率，按分区列出剩余空间」。按 `Enter` 发送，`Shift+Enter` 换行。直接在终端里输入的文字会交给 Shell。

先核对命令卡并选择执行或跳过，等待实际命令回执。只有收到本次命令的完成信号，才能确认执行结束并继续分析；输出暂时静默不代表命令完成。点击命令卡可查看完整命令和输出。模型提供思考过程时，也可以展开查看。查看之前的内容时，面板不会强行跳回最新输出。DeepSeek Flash 可关闭思考，或使用低、高、最大挡；具体接口行为见 [DeepSeek 官方文档](https://api-docs.deepseek.com/zh-cn/guides/thinking_mode/)。Anthropic Messages 采用服务商默认的思考设置，并保留接口实际返回的可显示思考及多轮所需内容；不将 DeepSeek 的思考挡位发送给 Anthropic。参见 [Anthropic 流式接口](https://platform.claude.com/docs/en/build-with-claude/streaming) 与 [Anthropic 工具调用](https://platform.claude.com/docs/en/agents-and-tools/tool-use/handle-tool-calls)。点击面板顶部的时钟图标可继续历史对话。AI 任务断线后的重连宽限期为 120 秒。

## 设置与数据

在 **应用中心 → 我的应用 → 对应应用 → 设置** 中调整终端参数。保存设置会重启服务，请先处理正在运行的任务。

<details>
<summary><strong>默认设置、数据目录与日志</strong></summary>

| 设置 | 默认值 | 说明 |
| --- | --- | --- |
| 默认 Shell | `/bin/bash` | 可改为已安装的 Shell 的绝对路径 |
| 默认工作目录 | `/root` | 新会话的起始位置 |
| 启动后自动执行的命令 | 空 | 填写后，每个新会话都会执行 |
| 会话空闲回收 | `0` 分钟 | 默认不按时间回收无人连接的会话 |
| 最大同时会话数 | `32` | 可设为 1 至 64，达到上限后暂停新建 |
| 严格校验管理员身份 | 开启 | 服务端校验网关注入的管理员标记 |

安装版通过 `/var/apps/nas-webterm/var/` 或 `/var/apps/nas-webterm-ai/var/` 访问各自的数据目录。

| 文件 | 用途 |
| --- | --- |
| `settings.env`、`info.log` | 启动设置、运行日志 |
| `webterm.pid`、`webterm.sup.pid` | 服务和守护进程的进程号 |
| `ai.json`、`ai-memory.md` | AI 配置及密钥、长期记忆 |
| `ai-history.json` | 最多保留 50 个对话，每个对话最多 200 轮 |

查看 AI 版的运行日志。普通版请将路径中的 `nas-webterm-ai` 换为 `nas-webterm`。

```bash
sudo tail -n 80 /var/apps/nas-webterm-ai/var/info.log
```

</details>

## 常见问题

| 现象 | 处理方式 |
| --- | --- |
| 桌面没有图标或页面返回 403 | 确认当前账号是 fnOS 管理员，并从飞牛桌面进入应用 |
| 安装后打开返回 404 | 在应用中心停止并重新启动应用，让网关重新注册入口 |
| 终端空白或提示会话已满 | 检查 Shell 路径和运行日志，确认是否有不再使用的会话 |
| `Ctrl+Shift+V` 无法粘贴 | HTTP 下可用 `Ctrl+V`。通过 HTTPS 访问时检查浏览器的剪贴板权限 |
| 找不到 AI 入口 | 确认打开的是 **Web 终端 AI**，尝试按 `Ctrl+Alt+K` |
| AI 连接失败 | 使用「测试连接」查看错误，检查 NAS 到模型接口的网络、模型名和密钥 |
| DeepSeek 返回 DSML 等内部工具标记，命令未执行 | 确认网关支持 Chat Completions 原生工具调用；不完整的工具调用不会执行。保存正确设置后重新发起任务，不要手工复制未经审核的命令 |
| AI 命令未能启动或完成 | 确认当前终端已回到空闲 Bash 提示符；若正在使用全屏程序或前台任务，先按自己的需要正常退出，再重新请求 |

仍有问题？[提交 Issue](https://github.com/Xinghe-0203/nas-webterm/issues/new) 时请附上 fnOS 版本、应用版本、处理器架构和复现步骤。分享截图或日志前请遮盖密钥、主机名及敏感命令参数。

## 开发与构建

在 Linux 或 WSL 中准备 Rust stable、Node.js 22+、npm、Python 3、C 编译器和 binutils。构建脚本会按需下载 `fnpack`。在 x86_64 主机上构建 ARM64 版本还需 `gcc-aarch64-linux-gnu` 和对应的 Rust 目标。

```bash
git clone https://github.com/Xinghe-0203/nas-webterm.git
cd nas-webterm
bash build.sh
```

默认构建两个版本的双架构安装包，输出到 `dist/`。脚本会检查二进制所需的 glibc 版本，最高允许 2.34。

<details>
<summary><strong>单独构建、测试与本地预览</strong></summary>

以下命令均从仓库根目录执行，按需选择。

```bash
# 仅构建 x86_64 普通版
bash build.sh --variant plain --arch x86_64

# 构建 AI 版并运行浏览器回归测试，需要 Chromium
bash build.sh --variant ai --with-browser

# 分别测试启用和关闭 AI 功能的 Rust 后端
cargo test --locked --manifest-path rust/Cargo.toml
cargo test --locked --manifest-path rust/Cargo.toml --no-default-features

# 校验默认构建生成的双架构安装包
bash tools/verify-fpk.sh dist/nas-webterm-1.3.2.fpk
bash tools/verify-fpk.sh dist/nas-webterm-ai-1.3.2.fpk
```

不打安装包也能本地联调：

```bash
cargo build --locked --manifest-path rust/Cargo.toml
npm --prefix web ci
npm --prefix web run build -- --mode ai
bash tools/dev.sh
```

打开 `http://127.0.0.1:18086/app/nas-webterm/`。普通版分别使用 Rust 的 `--no-default-features` 和前端的 `--mode plain`。开发服务口仅绑定回环，因为它不经过飞牛管理员校验。AI 联调建议使用 `tools/mock-ai.mjs` 在本机模拟模型，不需要真实密钥。Chromium 可用时，运行 `bash tools/verify-local-reliability.sh` 可用临时目录、本地模拟模型和独立回环端口测试全屏终端重连、慢命令等待及 AI 流重试，不需要 OpenCode 或真实 API Key。

应用源文件及页面构建逻辑使用 TypeScript；浏览器运行的 JS 是构建产物，不需要修改。保留的 `.mjs` 主要是独立测试和维护命令。

| 路径 | 内容 |
| --- | --- |
| [manifest](manifest) | 应用信息、版本和更新记录 |
| [cmd/](cmd/) · [wizard/](wizard/) | 应用生命周期脚本和安装向导 |
| [rust/src/](rust/src/) | 终端会话、网关接口及 AI 后端 |
| [web/src/](web/src/) | 终端、标签栏和 AI 面板 |
| [tools/](tools/) | 本地开发、截图及回归测试工具 |

</details>

## 许可证

本项目采用 [MIT License](LICENSE)。
