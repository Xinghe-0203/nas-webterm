<img src="ICON_256.PNG" alt="" width="64" height="64">

# Nas终端 · 飞牛应用中心专用版本

在 fnOS 桌面打开轻量 Rust / TypeScript 网页终端。当前分支为**商店专用低权限构建**，与 [GitHub 手动管理版 main](https://github.com/Xinghe-0203/nas-webterm/tree/main) 分开维护，尚未完成平台签名与最终上架验收。

| 应用 | 注册包名 | 功能 |
|---|---|---|
| Nas终端 | `nas-webterm` | 多标签独立 Bash、断线回放、搜索、分屏、移动端键栏、剪贴板和诊断。无模型调用。 |
| Nas终端 AI | `nas-webterm-ai` | 全部普通终端功能，另有模型解释和只读建议；必须显式同意 HTTPS 请求。助手不能自动执行命令。 |

## 界面预览（开发验收）

下列截图来自实际 Chromium 渲染的商店前端，终端及浏览器交互已在隔离测试运行，身份与模型端点使用测试数据。它们**不是**飞牛平台签名或审核结果。

[![桌面访问与权限](docs/screenshots/store-access-desktop.png)](docs/screenshots/store-access-desktop.png)

[![手机 AI 设置：数据去向与授权](docs/screenshots/store-model-mobile.png)](docs/screenshots/store-model-mobile.png)

## 安全边界

应用服务、终端均以飞牛分配的独立包账户运行。商店版没有 root 或其他 Linux 账户登录选项，不包含提权辅助进程，不开放额外 TCP 管理端口。统一网关管理员身份不等于 Linux root。终端写操作限制在专用 HOME，需要内核 Landlock ABI 3+；同账户不构成多租户隔离。AI 默认关闭，Key、配置和对话仅存内存，长期记忆/外部 tmux 不可用。详见[权限](docs/store/permissions.md)、[隐私](docs/store/privacy.md)、[使用协议](docs/store/terms.md)、[第三方组件声明](docs/store/THIRD_PARTY_NOTICES.md)。

## 安装与使用

待通过官方开发者签名和飞牛应用中心验收后，按设备架构选择商店专用 FPK。普通版和 AI 版包名不同，允许分别安装；同包名的手动管理版与商店版是互斥的部署方式，不自动转换旧账户或导入旧密钥。迁移前完成重要终端任务、备份需要的文件，按应用中心提示卸载旧配置后全新安装。

- 新建标签页，直接使用本应用专用 Bash；在底栏查看连接和身份；利用搜索、分组、分屏和键栏处理长日志。
- AI 版按提示配置用户自主选择的 HTTPS 模型端点，只在明确确认后发送请求或附带终端上下文。建议命令不会自动执行。
- 应用中心启停或重启 NAS 会终止普通后台终端；不要用它替代重要业务的服务管理和备份。模型会话/设置在服务停止时清除。

未签名的候选 FPK 只能用于隔离测试，**不应作为已审核上架的安装包**。

<details><summary>开发、构建与审核</summary>

商店构建工作流只在 `store/nas-terminal` 分支运行；确切架构、版本、SHA-256 及实际测试记录随候选产物生成。签名需由注册开发者在可信机器使用有效证书完成，不在仓库或 CI 保存私钥。使用已经审核的同一份签名字节在真实 fnOS 设备上执行首次安装、启停、终端账户、网络和隐私边界、升级回滚、卸载和性能测试。不能从模拟 CI 推断平台签名、审核或生产验收结果。

[申请、签名、提交与验收逐步清单](docs/store/submission.md)。

官方资料：[应用开发及签名](https://developer.fnnas.com/docs/quick-started/app-signing/)、[发布流程](https://developer.fnnas.com/docs/quick-started/publish-application/)、[应用权限](https://developer.fnnas.com/docs/core-concepts/privilege/)、[常见问题与 root 限制](https://developer.fnnas.com/docs/faq/)。

</details>
