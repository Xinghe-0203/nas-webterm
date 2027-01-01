#!/usr/bin/env bash
# cmd/main 的环境变量归属检查。
#
# fnOS 在某些批量启停场景下会把 A 应用的 TRIM_APPDEST/TRIM_PKGVAR
# 传给 B 应用的脚本。日志里出现过「微信时光机」的 stop 消息写进了
# nas-webterm-ai 的 info.log——两边都用 ${TRIM_PKGVAR:-...}，
# 变量一串，日志、数据、pid 文件就都写到别人家里去了。
#
# 所以 cmd/main 里有 check_env_owned_by_app：路径不属于本应用就拒绝执行。
# 这个脚本验证它真的拦得住。
#
# 用法：bash tools/verify-env-ownership.sh

set -u

ROOT="$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)"
MAIN="${ROOT}/cmd/main"
LAB="$(mktemp -d)" || exit 1
trap 'rm -rf -- "${LAB}"' EXIT
unset TRIM_TEMP_LOGFILE
mkdir -p "${LAB}/vol2/@appdata/wx-vault" || exit 1
printf '%s\n' 'other app fixture' > "${LAB}/expected.log" || exit 1
cp "${LAB}/expected.log" "${LAB}/vol2/@appdata/wx-vault/info.log" || exit 1

checks=0
failed=0

ok() {
    checks=$((checks + 1))
    printf '\033[32m✓\033[0m %s\n' "$1"
}

no() {
    checks=$((checks + 1))
    failed=$((failed + 1))
    printf '\033[31m✗\033[0m %s  %s\n' "$1" "${2:-}"
}

# 说明：本仓库的 cmd/main 里 APP_NAME 是 nas-webterm，
# 打包时构建脚本会按变体改成 nas-webterm / nas-webterm-ai。

# 1) 指向本应用的路径 → 允许
out="$(TRIM_APPDEST="${LAB}/var/apps/nas-webterm/target" \
       TRIM_PKGVAR="${LAB}/var/apps/nas-webterm/var" \
       TRIM_PKGHOME="${LAB}/var/apps/nas-webterm/home" \
       bash "${MAIN}" status 2>&1)"
rc=$?
if [ "${rc}" -eq 3 ] || [ "${rc}" -eq 0 ]; then
    ok "指向本应用时正常执行（status 返回 ${rc}）"
else
    no "指向本应用时正常执行" "返回 ${rc}: ${out}"
fi

# 2) 普通版不能认领并存的 AI 实例
out="$(TRIM_APPDEST="${LAB}/vol2/@appcenter/nas-webterm-ai" \
       TRIM_PKGVAR="${LAB}/vol2/@appdata/nas-webterm-ai" \
       TRIM_PKGHOME="${LAB}/vol2/@apphome/nas-webterm-ai" \
       bash "${MAIN}" status 2>&1)"
rc=$?
if [ "${rc}" -eq 1 ]; then
    ok "拒绝普通版操作 AI 版目录"
else
    no "拒绝普通版操作 AI 版目录" "返回 ${rc}"
fi

# 3) 指向别的应用 → 必须拒绝，且不能写进别人的日志
out="$(TRIM_APPDEST="${LAB}/vol2/@appcenter/wx-vault" \
       TRIM_PKGVAR="${LAB}/vol2/@appdata/wx-vault" \
       TRIM_PKGHOME="${LAB}/vol2/@apphome/wx-vault" \
       bash "${MAIN}" status 2>&1)"
rc=$?
if [ "${rc}" -eq 1 ] && [[ "${out}" == *不属于本应用* ]]; then
    ok "指向别的应用时拒绝执行（返回 ${rc}）"
else
    no "指向别的应用时拒绝执行" "返回 ${rc}，本该拒绝"
fi
if cmp -s "${LAB}/expected.log" "${LAB}/vol2/@appdata/wx-vault/info.log"; then
    ok "没有往别的应用的日志里写东西"
else
    no "没有往别的应用的日志里写东西" "模拟日志内容发生变化"
fi

# 4) 只有 PKGVAR 串了 → 也要拒绝
out="$(TRIM_APPDEST="${LAB}/vol2/@appcenter/nas-webterm-ai" \
       TRIM_PKGVAR="${LAB}/vol2/@appdata/wx-vault" \
       TRIM_PKGHOME="${LAB}/vol2/@apphome/nas-webterm-ai" \
       bash "${MAIN}" status 2>&1)"
rc=$?
if [ "${rc}" -eq 1 ] && [[ "${out}" == *不属于本应用* ]]; then
    ok "只有 PKGVAR 串了时也拒绝执行（返回 ${rc}）"
else
    no "只有 PKGVAR 串了时也拒绝执行" "返回 ${rc}，本该拒绝"
fi

# 5) 路径里带通配符 → 仍是字面路径，不能靠 glob 展开冒充本应用
out="$(TRIM_APPDEST="${LAB}/vol2/@appcenter/nas-webterm-ai" \
       TRIM_PKGVAR="${LAB}/vol2/@appdata/nas-webterm*" \
       TRIM_PKGHOME="${LAB}/vol2/@apphome/nas-webterm-ai" \
       bash "${MAIN}" status 2>&1)"
rc=$?
if [ "${rc}" -eq 1 ] && [[ "${out}" == *不属于本应用* ]]; then
    ok "通配符路径不会被展开冒充本应用（返回 ${rc}）"
else
    no "通配符路径不会被展开冒充本应用" "返回 ${rc}，本该拒绝"
fi

# 6) Every mutating callback must refuse a foreign data directory BEFORE logging,
# clearing configuration, or asking the launcher to stop anything.
for cb in install_init install_callback config_init config_callback save_settings upgrade_init upgrade_callback uninstall_init uninstall_callback; do
    if TRIM_APPDEST="${LAB}/var/apps/nas-webterm/target" \
       TRIM_PKGVAR="${LAB}/vol2/@appdata/wx-vault" TRIM_PKGHOME="${LAB}/var/apps/nas-webterm/home" \
       wizard_delete_data=true bash "${ROOT}/cmd/${cb}" >/dev/null 2>&1; then
        no "${cb} 拒绝其它应用目录"
    elif ! cmp -s "${LAB}/expected.log" "${LAB}/vol2/@appdata/wx-vault/info.log"; then
        no "${cb} 不修改其它应用文件"
    else
        ok "${cb} 在第一次写入前拒绝其它应用目录"
    fi
done

printf '\n结果：%d/%d 通过\n' "$((checks - failed))" "${checks}"
[ "${failed}" -eq 0 ] || exit 1
