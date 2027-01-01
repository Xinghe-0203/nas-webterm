# 诊断、配置迁移与发行验收

## 遇到卡顿或断线

打开终端的「新建旁 ▾ → 诊断与设置备份」。页面从本实例读取版本、存活会话、客户端数、历史回放缓冲和 **后端服务进程** RSS；不是整个 NAS 或所有终端子进程的内存。先预览，再下载 JSON。导出仅含这些固定字段和本标签页最近 32 个前后台/连网/检查事件（距打开页面的秒数）；不扫描、不上传原始日志、命令、终端屏幕、模型对话、密钥、账号、路径、PID、会话 ID、主机名或 IP。健康检查失败不下载旧结果。浏览器报告在线不代表 NAS 一定可达。

- 在相同操作前后比较会话和客户端数量；正常断开页面并不等同于结束 Shell。RSS 达到高水位后未立即下降，单凭一次快照不能认定泄漏。
- 「导出显示设置」仅包含已保存的主题与字号。另一浏览器导入时先显示预览，确认后保存，下次打开生效；不重启服务、执行命令或覆盖其他偏好。拒绝超过 4 KiB、未知字段及越界字号。快捷命令分组等可能包含敏感信息，不会导出。
- 管理员还可选择在 NAS **本机**迁移两项会话限额（可选 Python 3，普通 Web UI 不依赖 Python）。使用对应版本的应用安装目录里的 `cmd/support_limits`，以设置目录的所有者身份运行。备份不含 Shell 路径、启动命令、用户选择、模型配置、聊天历史、浏览器偏好，不能用来克隆整台 NAS。

```sh
# 在对应应用的安装目录下执行，文件保存在自己选定的私有目录。
umask 077
./cmd/support_limits export > "$HOME/nas-webterm-limits.json"
./cmd/support_limits preview < "$HOME/nas-webterm-limits.json"
# 只有确认差异后才运行 apply。它不停止应用。
./cmd/support_limits apply < "$HOME/nas-webterm-limits.json"
```

还原会保留同文件其他行，按应用配置锁原子替换两项数值（文件 0600），不会还原/提高账户权限。已相同的数值不会触碰文件。修改在下次服务启动时生效；先结束重要终端任务，再手动重启。

## 可复现的 PTY 长稳/性能验收

需要 Linux、Bash、awk、Node.js 22+ 与可执行的本项目服务。只在隔离、普通用户的测试机运行。脚本**自行**启动临时 HOME、临时服务和 loopback 端口，无连接现有 NAS 的参数。每个 WebSocket 对应一条真实 PTY；多会话并发写入逐行编号的合成输出并逐行核对；轮流断开/重连，验证同一 sid、同一 shell PID 及上一轮结果回放。完成后请求逐个删除测试会话，验证服务内的客户端/会话/回放字节归零并关闭该临时服务。异常时也终止服务、删除临时 HOME。

```sh
cargo build --release --locked --manifest-path rust/Cargo.toml
BIN="$PWD/rust/target/release/nas-webterm"
# 15 秒快速回归
node tools/soak-terminal.mjs --bin "$BIN" --seconds 15 --sessions 4 --rows 128
# 真正 24 小时的值守验证。请保持测试机运行；若中途停止，不计通过。
node tools/soak-terminal.mjs --bin "$BIN" --seconds 86400 --sessions 8 \
  --rows 256 --interval 5 --rss-mib 256 --json /tmp/nwt-24h-result.json
# 72 小时改为 --seconds 259200，选不同输出路径；不会覆盖已有报告。
```

报告给出实际墙钟运行时长、轮数、成功重连次数、核对行数、WebSocket 收包字节数（含回放）、首末/峰值 RSS、回放峰值，以及指令发出至整批输出核对完成的 P95 毫秒上界（2 的幂次分桶）。进程 RSS 上限可按测试机配置调整；这不是硬件性能承诺。脚本固定内存计数，不保存原始输出；它不模拟公网抖动、实体手机输入法，也不替代浏览器长会话或物理 NAS 验收。**15 秒 CI 或加速轮次不得写作通过 24/72 小时。**

## GitHub 发布核对

1. PR 回归、双版 FPK 构建与旧版升级通过后合并。**使用合并后 main 的构建**，确认完整提交 SHA、版本、回归/构建 run 和普通版/AI 版包名。仅文档变更可在 main 手动触发构建。
2. 在 GitHub 托管 runner，单独的 main-only job 才拥有短期 `id-token` 和 attestation 写权限。该 job 不检出源码，也不运行 FPK，只下载**当前 run**的包、核对两个明确的文件名和 SHA-256，再由 GitHub [actions/attest](https://github.com/actions/attest) 签发构建来源证明；两个文件都要核验。普通 PR 及功能分支不获签名权限。
3. 只有 main 的回归、构建、来源证明均通过，才把 tag 指向这个确切的提交并上传**同一 run 的文件**。下载公开附件后对比 SHA-256 与构建产物。用支持 attestation 的新版 [GitHub CLI](https://cli.github.com/manual/gh_attestation_verify) 额外验证来源，`COMMIT` 取该版 tag 的完整提交 SHA：
   ```sh
   sha256sum -c ./*.fpk.sha256
   for file in ./*.fpk; do
     gh attestation verify "$file" --repo Xinghe-0203/nas-webterm \
       --source-ref refs/heads/main --source-digest "$COMMIT" \
       --signer-workflow Xinghe-0203/nas-webterm/.github/workflows/build-fpk.yml || exit 1
   done
   ```
   来源证明仅适用于引入此流程后**确实生成证明**的版本；不要对历史版或另行重签后的新字节做同一证明。SHA-256 核对完整性，不能单独证明作者身份。
4. 在隔离 fnOS 测试机分别验证：首次安装、选择普通用户/显式 root、拒绝不存在/无权限账户、普通用户文件权限、系统重启、管理界面访问权限、升级数据保留、卸载与备份恢复。记录 fnOS 版本、架构、是否真实应用中心验收。未跑项目明确标「未验」，不能从 Debian/容器 CI 推断。
5. **GitHub 来源证明 ≠ 飞牛开发者签名 ≠ 飞牛应用中心上架**。官方要求[使用飞牛开发者证书签名](https://developer.fnnas.com/docs/quick-started/app-signing/)；[fnpack 手册](https://developer.fnnas.com/docs/cli/fnpack/)说明工具版本和参数。未取得有效官方证书时，不能宣称平台签名成功。云端不收集或上传私钥。

### 已有飞牛开发者证书的维护者

先取得已通过验收的 `dist/plain` 与 `dist/ai` 分版目录；在独立、受信任的签名电脑，用支持 `build --key/--cert` 的 fnpack 执行以下命令。证书和私钥必须在仓库及打包目录之外；不要把它们放在 Issues、聊天、作业日志或仓库中。此脚本不含凭据、不申请或注销证书，不修改已发布附件，不回退到 unsigned 模式。

```sh
bash tools/package-fnos-signed.sh ./dist ./signed-release \
  /opt/fnpack /private/path/developer.key /private/path/developer.crt
```

工具检查本地私钥权限、双架构载荷、签名元数据以及包内证书与所给证书是否一致，生成新的校验文件。它**不**替代平台验证证书有效/未撤销、应用归属及实机安装签名；切勿将两个文件仅改名为「已官方认证」。

### v1.3.9 新增的安装回归门禁

- 对实际生成的 FPK 解包，并保留原始执行位、验证内外层所有权；不能由模拟安装脚本偷偷 chmod 后再宣称包可用。
- 模拟应用中心分阶段调用：安装前无向导字段、无最终载荷，随后应用文件，再在安装回调阶段提交账户选项；验证拒绝无效身份、普通账户与显式 root 的分离。
- 对两种 FPK 分别使用已发布的 v1.3.7、v1.3.8 包作为升级输入，固定下载地址与 SHA-256，验证配置、权限、启动和卸载流程；平台自身的真实安装仍需隔离 fnOS 设备验收。
- AI 版从官方 v1.2.5、v1.2.6、v1.3.0～v1.3.8 跨版本升级时，旧版使用普通版账户的 ACL 需要一次窄范围迁移。仅允许与已公布发行件完全匹配的清单、权限配置和启动脚本；不执行旧程序，不把其他账户授权给新安装，不读取或打印密钥。此兼容性测试模拟 fnOS 的两个升级阶段，不等于每个版本都在真机应用中心跑通。改包或不在清单内的版本不自动接管旧权限；请备份、记录旧版版本和应用中心错误码，不要卸载重装或放宽目录权限。
- 升级要求旧服务完全退出：若提示仍有 `app.sock`，可能是活跃服务，也可能是异常退出留下的文件。先在应用中心停止后重试；若已经显示停止仍报错，保留现场，请勿手动删 socket、设置、密钥或聊天记录。
- 性能评估分层记录：后端真实 PTY、浏览器排队与绘屏、AI 历史请求、实际长稳时长分别报告。局部函数的加速倍数不能等同于端到端；中断的长稳测试不累计、不冒充完成。

#### 同一云端 Linux 主机的优化对照（合成数据）

以下均对照 v1.3.8；它们不是 NAS 的实际速度保证。后端 256 MiB / 4 KiB 块，五轮中位数，重连回放逐字节核验：纯文本接收与回放由 676.3 ms 降至 254.8 ms（2.65×），ANSI 彩色由 1073.8 ms 降至 553.1 ms（1.94×）。四个真实 Bash PTY/WebSocket 的 15 秒测试，旧/新各两轮，平均核验行数增加约 7%，无错行，峰值进程 RSS 没有证明下降。AI 聊天历史约 3.57 MB，正式构建在 loopback HTTP GET 各 120 次，P95 从 13.335 ms 降至 2.370 ms（5.63×）；响应 JSON 与长度一致。可用 `tools/bench-ai-history.py`、`tools/bench-terminal-output.mjs` 复跑相应合成实验；真实 xterm 绘制仍受浏览器和硬件影响，不宣称整个 UI 或系统提升百倍。真实 fnOS 安装及持续 24h 验收另记，不以短测代替。
