# 飞牛应用中心提交与签名验收清单

本分支独立维护商店专用低权限版，**不合并至管理员版 main**。两种应用身份分别为：

| 注册包名 | 应用名称 | 上传的包 |
|---|---|---|
| `nas-webterm` | `Nas终端` | 普通版，每个架构独立签名包 |
| `nas-webterm-ai` | `Nas终端 AI` | AI 只读建议版，每个架构独立签名包 |

不同架构分别使用 `platform=x86` 或 `platform=arm` 的 FPK。不可将两个应用上传到同一个注册标识，也不能将管理员版或双架构手动安装包提交到商店。实际提交时应根据验收过的硬件选择支持的平台，不把 Linux CI 或 x86 仿真结果宣称为 ARM64 实机验收。

## 取得经验证的未签名候选

从本分支精确提交的 [store-candidates Actions](https://github.com/Xinghe-0203/nas-webterm/actions/workflows/store-candidates.yml) 运行中下载 `unsigned-store-x86_64-<commit>` 或 `unsigned-store-aarch64-<commit>` 的 ZIP。展开后确认每个包名含 `-store-<arch>-unsigned.fpk`，并在解包目录运行：

```sh
sha256sum -c -- *.sha256
```

在同一源码提交运行以下核验，`PATH_TO_FPK` 为对应文件：

```sh
python3 tools/store-package.py verify PATH_TO_FPK
```

若候选来源、版本、架构或 SHA-256 不符，勿签名。应用中心正式审核依赖持有人有效开发者证书。

## 在开发者本机签名

从 [飞牛官方 CLI 文档](https://developer.fnnas.com/docs/cli/fnpack/) 获取当前适用于签名电脑的 fnpack（本轮核验 1.3.4 支持 `build --key --cert`）。先研读[官方签名流程](https://developer.fnnas.com/docs/quick-started/app-signing/)，获取本人开发者证书。不要向开发者工具、第三方服务、GitHub 或 AI 对话上传私钥；将私钥权限设为仅本人可读，证书及私钥保存在仓库和上传路径之外。

在 **Linux 签名机**、同一已验收的 store 源码提交内执行（下例填写自己本机的路径；无需把私钥内容复制到命令行）：

```sh
chmod 600 /private/path/developer.key
bash tools/package-fnos-signed.sh \
  /path/to/nas-webterm-1.3.9-store-x86_64-unsigned.fpk \
  /path/to/new-signed-output \
  /path/to/official/fnpack \
  /private/path/developer.key /private/path/developer.crt
```

对所需的每个应用及架构分别执行，使用各自未存在的输出目录。检查 `-signed.fpk` 及对应 `.sha256`；脚本会比较原始未签名候选与签名后有效载荷及控制文件，并确认嵌入的开发者证书与输入相同。官方工具拒绝无效证书时脚本停止，不生成可交付的签名包。本轮用一次性合成自签证书实测已被官方工具拒签，不能当成官方签名成功。所有签名成功、证书有效性、平台接受和最终签名字节测试仍必须在持有人可信环境实测。

## 提交前真实环境门禁

- 分别首次安装两版，查看应用名称、包名、架构与向导；不默认启用 AI，不显示 root 切换。非法向导输入应提示错误且不损坏原数据。
- 真实 fnOS 应用中心启用 / 停用 / 再启用、重启 NAS、升级同类商店版本及卸载保留数据；手动管理员版不得直接跨配置升级。检查网关仅接受飞牛管理员身份、无额外 TCP 入口、专用用户运行、禁止越界写入和伪网关。
- 普通终端功能、键盘鼠标和实际手机触摸交互，重连、长时间运行、资源上限检查。AI 分别使用有权访问的模型端点验证，明确同意才请求、只读、不持久化 Key；本地 TLS fixture 不等于商业模型实测。
- 在平台给对应应用填入准确的[权限说明](permissions.md)、[隐私说明](privacy.md)、[使用协议](terms.md)与开发者联系方式。截图必须来自实际已验收版本，避免包含测试证书、密钥、NAS 真实位置、终端私密内容或管理版权限；普通版截图不能冒充 AI 版。
- 按[官方应用发布流程](https://developer.fnnas.com/docs/quick-started/publish-application/)上传对应签名包，完成平台解析/材料审核；审核通过后才由开发者执行发布。GitHub CI 通过、包已签名、应用中心审核通过与实际发布是不同状态。
