#!/usr/bin/env bash
# Compatibility notice only. Do not unpack a privileged app over a live NAS
# installation: the package manager owns registration, identity, upgrade
# rollback and volume selection. Do not inspect or execute the supplied FPK.
message='此脚本已停用，不会安装、卸载或修改任何文件。
请在飞牛桌面打开「应用中心 → 我的应用 → 手动安装」，选择已核对 SHA-256 的 .fpk。升级时选择与现有安装相同的普通版或 AI 版，不必先卸载。
安装向导会要求选择终端执行账户；普通用户填写已有 Linux 用户名，管理员须手动确认 ROOT。不要把密码传给脚本。
开发者如需 Linux 隔离模拟，可在独立临时测试环境使用 tools/install-sim.sh。模拟不能替代飞牛应用中心安装。'
printf '%s\n' "$message" >&2
case "${1-}" in -h|--help) exit 0 ;; *) exit 2 ;; esac
