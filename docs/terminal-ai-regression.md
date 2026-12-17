# 终端和 AI 稳定性回归

## 如何本地验证

需要 Linux、Rust stable、Node.js 22+、npm，以及 Chromium（也可通过 `CHROME_BIN` 指定）。不需要安装 FPK、访问 NAS 或配置真实模型密钥。

```bash
npm --prefix web ci
cargo test --locked --manifest-path rust/Cargo.toml
cargo test --locked --manifest-path rust/Cargo.toml --no-default-features
cargo build --locked --manifest-path rust/Cargo.toml
bash tools/verify-local-reliability.sh
```

集成脚本使用临时目录和回环端口，结束时清理测试进程。它验证全屏终端关闭网页后接回原会话、一次慢命令只进入 PTY 一次，以及 AI 流中断后重试和停止的状态。使用 Node.js 24 时，另可运行 `node --test tools/verify-ai-provider.ts`，用真实 Rust 服务和本地模拟接口检查消息格式、首字节前取消、错误处理和密钥保护。

普通平铺终端输出有有界滚动历史，不保证无限保留；全屏 TUI 使用备用屏幕，鼠标事件也可能由 TUI 自己接管。围绕这两种模式分别测试，不把它们混为一谈。

## 覆盖范围

- Chromium：终端输出超过滚动历史上限，标签页隐藏以后继续输出再回来上翻，缩到很窄后恢复，跨块 UTF-8/控制序列，全屏界面重连。
- AI 面板：流式思考、长 Markdown、命令卡在实时及历史状态展开和折叠；手动向上读时不跟随，回底后恢复跟随。
- AI 模型与任务：DeepSeek Flash 的 `low`、`high`、`max` 和关闭思考；通用模型不会收到 DeepSeek 专属开关；慢命令、停止、丢失首个响应、断线回放和过期任务。
- 构建：普通版和 AI 版均做 TypeScript 检查、Vite 构建与本地网关前缀加载；普通版不打包 AI 页面和驱动。
- 本轮并未验证真实模型服务、实际 fnOS 安装和多日挂起。云端无法进行 Unix socket 冒烟，因此回环 HTTP/WS 结果不代替安装包实机验收。

参考：[xterm.js 6.0.0 发布说明](https://github.com/xtermjs/xterm.js/releases/tag/6.0.0)、[xterm.js 流量控制](https://xtermjs.org/docs/guides/flowcontrol/)、[DeepSeek 思考模式](https://api-docs.deepseek.com/zh-cn/guides/thinking_mode/)。
