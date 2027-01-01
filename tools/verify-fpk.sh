#!/bin/bash
# .fpk 产物校验（针对 Rust 后端定制）
#
# 先调用 fnos-fpk-app 技能自带的官方校验脚本（结构/manifest/图标/权限/wizard），
# 再补充本项目特有的检查：
#   - app/server/ 下存在所选架构的 ELF，且架构正确；
#   - cmd/main 里的架构分支与二进制命名一致；
#   - 包内没有混入开发产物（node_modules、target、.git、源码）。
#
# 官方脚本里有一条 `载荷包含 server/server.js` 是 Node 模板专属假设，
# 本应用后端是 Rust 二进制，该条按“不适用”处理并在输出中标注。

set -uo pipefail

ROOT="$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)"
FPK="${1:-}"
[ -n "${FPK}" ] || { echo "用法: $0 <path/to/app.fpk> [x86_64|aarch64|both]" >&2; exit 2; }
[ -f "${FPK}" ] || { echo "找不到文件: ${FPK}" >&2; exit 2; }
FPK="$(CDPATH= cd -- "$(dirname -- "${FPK}")" && pwd)/$(basename "${FPK}")"

case "${2:-both}" in
    x86_64|aarch64) arches=("$2") ;;
    both|all) arches=(x86_64 aarch64) ;;
    *) echo "不支持的架构：$2" >&2; exit 2 ;;
esac
PASS=0
FAIL=0
SKIP=0

ok() { PASS=$((PASS + 1)); printf '  \033[32m✓\033[0m %s  %s\n' "$1" "${2:-}"; }
bad() { FAIL=$((FAIL + 1)); printf '  \033[31m✗\033[0m %s  %s\n' "$1" "${2:-}"; }
skip() { SKIP=$((SKIP + 1)); printf '  \033[33m-\033[0m %s  %s\n' "$1" "${2:-}"; }

python3 "${ROOT}/tools/verify-fpk-headers.py" "${FPK}" || exit 1

find_official() {
    local candidate
    for candidate in \
        "${SKILL_DIR:-}/scripts/verify-fpk.sh" \
        "${ROOT}/.zcode/skills/fnos-fpk-app/scripts/verify-fpk.sh" \
        "${HOME:-}/.agents/skills/fnos-fpk-app/scripts/verify-fpk.sh" \
        "/vol2/1000/Code/AgentWorkspace/.zcode/skills/fnos-fpk-app/scripts/verify-fpk.sh"; do
        if [ -n "${candidate}" ] && [ -f "${candidate}" ]; then
            printf '%s' "${candidate}"
            return 0
        fi
    done
    return 1
}

TMP_DIR="$(mktemp -d)"
trap 'rm -rf "${TMP_DIR}"' EXIT

printf '\033[1m== 1/3 官方结构校验（fnos-fpk-app）\033[0m\n'
OFFICIAL="$(find_official || true)"
if [ -n "${OFFICIAL}" ]; then
    OFFICIAL_OUT="${TMP_DIR}/official.txt"
    bash "${OFFICIAL}" "${FPK}" 2>&1 | sed 's/\x1b\[[0-9;]*m//g' > "${OFFICIAL_OUT}" || true
    # 逐条转述单条检查结果（形如 "  ✓ 名称  详情"）；汇总行忽略。
    # 官方脚本里 server/server.js 是 Node 模板专属假设，Rust 后端按不适用处理。
    while IFS= read -r line; do
        case "${line}" in
            '  ✓ '* | '  ✓'*) ok "$(printf '%s' "${line}" | sed 's/^ *✓ *//')" "" ;;
            '  ✗ '* | '  ✗'*)
                text="$(printf '%s' "${line}" | sed 's/^ *✗ *//')"
                case "${text}" in
                    *server/server.js*) skip "载荷包含 server/server.js" "（Rust 后端，无 Node 脚本）" ;;
                    *) bad "${text}" "" ;;
                esac
                ;;
        esac
    done < "${OFFICIAL_OUT}"
else
    skip "官方校验脚本" "（未找到 fnos-fpk-app 技能，仅执行本项目检查）"
fi

printf '\n\033[1m== 2/3 Rust 载荷\033[0m\n'
mkdir -p "${TMP_DIR}/x"
tar -xzf "${FPK}" -C "${TMP_DIR}/x" app.tgz manifest cmd/main 2>/dev/null || { bad "读取包元数据"; exit 1; }
if [ -f "${TMP_DIR}/x/app.tgz" ]; then
    actual_md5="$(md5sum "${TMP_DIR}/x/app.tgz" | awk '{print $1}')"
    expected_md5="$(sed -n 's/^checksum[[:space:]]*=[[:space:]]*//p' "${TMP_DIR}/x/manifest" | head -n1 | tr -d '[:space:]')"
    if [ -n "${expected_md5}" ] && [ "${actual_md5}" = "${expected_md5}" ]; then
        ok "manifest checksum 与 app.tgz 一致"
    else
        bad "manifest checksum 与 app.tgz 一致" "（缺失或不匹配）"
    fi
    mkdir -p "${TMP_DIR}/app"
    tar -xzf "${TMP_DIR}/x/app.tgz" -C "${TMP_DIR}/app" || exit 1
    ok "app.tgz 已解包"

    # App Center ACLs derive from the declared package account. Edition
    # separation requires distinct app IDs, usernames and groups in BOTH copies.
    if tar -xzf "${FPK}" -C "${TMP_DIR}/x" config/privilege 2>/dev/null &&
        python3 - "${TMP_DIR}/x/manifest" "${TMP_DIR}/x/config/privilege" "${TMP_DIR}/app/config/privilege" <<'PY_PRIVILEGE'
import json
import pathlib
import sys
manifest, outer, inner = (pathlib.Path(x) for x in sys.argv[1:])
app = next(v.strip() for k, v in (ln.split("=", 1) for ln in manifest.read_text().splitlines() if "=" in ln) if k.strip() == "appname")
for file in (outer, inner):
    data = json.loads(file.read_text())
    assert data["username"] == data["groupname"] == app, "wrong edition package identity"
    assert data["defaults"]["run-as"] == "root", "wrong manual package execution identity"
PY_PRIVILEGE
    then
        ok "config/privilege 与应用版别身份一致"
    else
        bad "config/privilege 与应用版别身份一致"
    fi

    # The trusted digest index lives in cmd, not alongside the payload whose
    # native App Center ACL must be narrowed. Independently regenerate it to
    # prove both exact bytes and complete immutable file coverage.
    if tar -xzf "${FPK}" -C "${TMP_DIR}/x" cmd/payload.sha256 2>/dev/null &&
        (cd "${TMP_DIR}/app" && find server ui -type f -print0 | LC_ALL=C sort -z | xargs -0 sha256sum --) |
        cmp -s - "${TMP_DIR}/x/cmd/payload.sha256"; then
        ok "cmd/payload.sha256 完整覆盖程序与界面资源"
    else
        bad "cmd/payload.sha256 完整覆盖程序与界面资源"
    fi

    for arch in "${arches[@]}"; do
        bin="${TMP_DIR}/app/server/nas-webterm-${arch}"
        if [ -x "${bin}" ]; then
            ok "server/nas-webterm-${arch} 存在且可执行"
        else
            bad "server/nas-webterm-${arch} 存在且可执行"
            continue
        fi
        if command -v file >/dev/null 2>&1; then
            desc="$(file -b "${bin}")"
            case "${arch}" in
                x86_64) want='x86-64' ;;
                aarch64) want='aarch64' ;;
            esac
            case "${desc}" in
                *${want}*) ok "server/nas-webterm-${arch} 架构正确" "${desc%% *}" ;;
                *) bad "server/nas-webterm-${arch} 架构正确" "${desc}" ;;
            esac
        fi
        # fnOS 基于 Debian 12 / glibc 2.36；要求更高版本会导致启动日志里
        # 出现 “weak version not found”，进程/线程相关功能不保证正常。
        required="$(LC_ALL=C grep -aoE 'GLIBC_[0-9]+(\.[0-9]+)+' "${bin}" 2>/dev/null |
            sort -V | tail -n1 || true)"
        if [ -z "${required}" ]; then
            skip "server/nas-webterm-${arch} glibc 兼容" "（未读到 GLIBC 版本）"
        elif [ "$(printf '%s\n' 2.34 "${required#GLIBC_}" | sort -V | tail -n1)" = "2.34" ]; then
            ok "server/nas-webterm-${arch} 不高于 glibc 2.34" "${required}"
        else
            bad "server/nas-webterm-${arch} 不高于 glibc 2.34" "需要 ${required}"
        fi
    done

    # 不该进包的东西
    tar -tzf "${TMP_DIR}/x/app.tgz" > "${TMP_DIR}/entries" || exit 1
    for junk in 'node_modules/' '.git/' 'rust/target/' 'src/main.rs' 'web/src/'; do
        if grep -Fq -- "${junk}" "${TMP_DIR}/entries"; then
            bad "包内无开发产物 ${junk}"
        else
            ok "包内无开发产物 ${junk}"
        fi
    done

    if [ -f "${TMP_DIR}/app/ui/index.html" ]; then
        grep -q '__FN_BASE_RAW__' "${TMP_DIR}/app/ui/index.html" &&
            ok "index.html 保留网关前缀注入点" || bad "index.html 保留网关前缀注入点"
        grep -q '<base ' "${TMP_DIR}/app/ui/index.html" &&
            bad "index.html 不含 <base> 标签" || ok "index.html 不含 <base> 标签"
    else
        bad "ui/index.html 存在"
    fi
else
    bad "app.tgz 已解包"
fi

printf '\n\033[1m== 3/3 生命周期脚本一致性\033[0m\n'
if [ -f "${TMP_DIR}/x/cmd/main" ]; then
    grep -q 'nas-webterm-${arch}' "${TMP_DIR}/x/cmd/main" &&
        ok "cmd/main 按架构选择二进制" || bad "cmd/main 按架构选择二进制"
    grep -q 'socket-mode' "${TMP_DIR}/x/cmd/main" &&
        ok "cmd/main 传入 socket 权限" || bad "cmd/main 传入 socket 权限"
    if command -v shellcheck >/dev/null 2>&1; then
        if shellcheck -S warning "${TMP_DIR}/x/cmd/main"; then
            ok "cmd/main shellcheck 无告警"
        else
            bad "cmd/main shellcheck 无告警"
        fi
    else
        skip "cmd/main shellcheck" "（未安装 shellcheck）"
    fi
fi

printf '\n通过 %d，不适用 %d，失败 %d\n' "${PASS}" "${SKIP}" "${FAIL}"
[ "${FAIL}" -eq 0 ] || exit 1
