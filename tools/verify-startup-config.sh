#!/bin/bash
# Exercise the fnOS callbacks and lifecycle entry point with an argv-only server.
set -euo pipefail

ROOT="$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)"
TMP="$(mktemp -d)"
trap 'rm -rf -- "${TMP}"' EXIT
export TRIM_APPDEST="${TMP}/nas-webterm/target"
export TRIM_PKGVAR="${TMP}/nas-webterm/var"
export TRIM_PKGHOME="${TMP}/nas-webterm/home"
if (( EUID == 0 )); then
    export wizard_account_mode=root wizard_root_ack=ROOT
else
    export wizard_account_mode=ordinary wizard_account_name="$(id -un)"
fi
export NAS_WEBTERM_NO_SUPERVISE=1
export ARG_CAPTURE="${TMP}/server-argv"
mkdir -p "${TRIM_APPDEST}"/{server,ui} "${TRIM_PKGVAR}" "${TRIM_PKGHOME}"
mkdir "${TMP}/cmd"
# Match the executable permissions assigned by build.sh during packaging.
install -m 755 "${ROOT}/cmd/"{main,save_settings,install_callback,config_init,config_callback,upgrade_callback,uninstall_callback} "${TMP}/cmd/"
touch "${TRIM_APPDEST}/ui/index.html"
cat > "${TRIM_APPDEST}/server/nas-webterm" <<'SERVER'
#!/bin/bash
# Capture the arguments; never start a service or run a configured command.
printf '%s\0' "$@" > "${ARG_CAPTURE:?}"
SERVER
chmod +x "${TRIM_APPDEST}/server/nas-webterm"

expect_arg() {
    local flag="$1" expected="$2" i
    local -a argv
    mapfile -d '' -t argv < "${ARG_CAPTURE}"
    for ((i = 0; i + 1 < ${#argv[@]}; i++)); do
        if [[ "${argv[i]}" == "${flag}" && "${argv[i+1]}" == "${expected}" ]]; then
            return 0
        fi
    done
    printf 'Missing or changed argument: %s (expected %q)\n' "${flag}" "${expected}" >&2
    return 1
}

# A configuration written by older releases uses the same unquoted data format.
printf '%s\n' 'DEFAULT_SHELL=/bin/bash' 'DEFAULT_CWD=/tmp/Project Space' \
    'STARTUP_COMMAND=example --mode=read-only' 'IDLE_MINUTES=7' \
    'MAX_SESSIONS=12' 'STRICT_ADMIN=false' 'SOCKET_MODE=660' 'UNUSED_SETTING=ignored' \
    > "${TRIM_PKGVAR}/settings.env"
# Missing bindings refuse to start; old data may be migrated only during a
# known pre-identity upgrade, preserving that package's process identity.
if bash "${TMP}/cmd/main" start 2>/dev/null; then echo "missing account fell back"; exit 1; fi
TRIM_OLD_APPVER=1.3.7 bash "${TMP}/cmd/upgrade_callback"
expect_arg --terminal-identity "$(id -un):$(id -u)"
expect_arg --startup-command 'example --mode=read-only'
expect_arg --cwd '/tmp/Project Space'
expect_arg --idle-minutes 7
expect_arg --max-sessions 12
expect_arg --require-admin true
expect_arg --socket-mode 600

# The fresh install must set a real ordinary user (or explicitly consent to root).
# The settings form defaults to retaining the already selected user.
# A fresh install also writes a complete command with arguments.
install_command='example --profile "fresh install"'
wizard_startup_command="${install_command}" bash "${TMP}/cmd/install_callback"
unset wizard_account_mode wizard_account_name wizard_root_ack
rm -f "${ARG_CAPTURE}"
bash "${TMP}/cmd/main" start
expect_arg --startup-command "${install_command}"

# A missing persisted cwd is an implicit login-home choice for ordinary
# accounts, not the privileged daemon's directory. Keep root's previous default.
cp "${TRIM_PKGVAR}/settings.env" "${TMP}/before-implicit-home"
sed -i '/^DEFAULT_CWD=/d' "${TRIM_PKGVAR}/settings.env"
env -u DEFAULT_CWD bash "${TMP}/cmd/config_callback"
if (( EUID == 0 )); then expect_arg --cwd /root; else expect_arg --cwd '~'; fi
! grep -q '^DEFAULT_CWD=' "${TRIM_PKGVAR}/settings.env"
cp "${TMP}/before-implicit-home" "${TRIM_PKGVAR}/settings.env"

# The settings callback restarts the application; check the exact argument it passes.
saved_command='example "two words" path\with\slashes key=value'
rm -f "${ARG_CAPTURE}"
wizard_startup_command="${saved_command}" bash "${TMP}/cmd/config_callback"
expect_arg --startup-command "${saved_command}"

expect_arg --socket-mode 600
cp "${TRIM_PKGVAR}/settings.env" "${TMP}/saved-settings"
rm -f "${ARG_CAPTURE}"
if wizard_startup_command=$'first line\nsecond line' bash "${TMP}/cmd/config_callback"; then
    echo "multiline setting unexpectedly saved" >&2
    exit 1
fi
cmp "${TMP}/saved-settings" "${TRIM_PKGVAR}/settings.env"
[[ ! -e "${ARG_CAPTURE}" ]]

# Required callbacks reject invalid settings, including values too large for
# shell arithmetic. The preflight may see old values, so does not interpret them.
for pair in 'wizard_idle_minutes=10081' 'wizard_idle_minutes=9999999999999999999999999' \
            'wizard_max_sessions=65' 'wizard_max_sessions=0' 'wizard_max_sessions=2:3' \
            'wizard_strict_admin=invalid'; do
    env "wizard_default_shell=/bin/bash" "wizard_default_cwd=/tmp" "$pair" \
        bash "${TMP}/cmd/config_init"
    [[ ! -e "${ARG_CAPTURE}" ]]
    for callback in install_callback config_callback; do
        if env "wizard_default_shell=/bin/bash" "wizard_default_cwd=/tmp" "$pair" \
            bash "${TMP}/cmd/$callback" 2>"${TMP}/validation.err"; then
            echo "$callback accepted invalid input: $pair" >&2; exit 1
        fi
        [[ -s "${TMP}/validation.err" && ! -e "${ARG_CAPTURE}" ]]
        cmp "${TMP}/saved-settings" "${TRIM_PKGVAR}/settings.env"
    done
done
# Decimal with leading zeros is valid; a value containing 8 or 9 must not be parsed as octal.
wizard_default_shell=/bin/bash wizard_default_cwd=/tmp wizard_max_sessions=0009 \
    wizard_idle_minutes=10080 wizard_strict_admin=TRUE bash "${TMP}/cmd/config_init"
# Failure to start the upgraded backend must be returned to the package manager.
mkdir -p "${TMP}/broken"
install -m 755 "${ROOT}/cmd/"{config_callback,save_settings,upgrade_callback} "${TMP}/broken/"
echo 'unchanged-marker' > "${TMP}/original"
cat > "${TMP}/broken/main" <<'FAKE'
#!/bin/bash
set -eu
[[ "$1" != __check_paths ]] || exit 0
printf '%s\n' "$1" >> "${TEST_TRACE:?}"
# Hold the first transaction open while a second settings form arrives.
if [[ -n "${TEST_GATE:-}" ]]; then
    : > "${TEST_GATE}.entered"
    for _ in {1..200}; do [[ -e "${TEST_GATE}.release" ]] && break; sleep .025; done
fi
[[ "${TEST_FAIL:-0}" == 0 ]]
FAKE
chmod 755 "${TMP}/broken/main"
export TEST_TRACE="${TMP}/apply.trace"
# A no-op upgrade whose *start* fails must report failure but not change anything.
if TEST_FAIL=1 bash "${TMP}/broken/upgrade_callback" 2>"${TMP}/upgrade.err"; then
    echo "failed backend launch was reported as a successful upgrade" >&2; exit 1
fi
[[ -s "${TMP}/upgrade.err" && ! -e "${ARG_CAPTURE}" ]]
cmp "${TMP}/saved-settings" "${TRIM_PKGVAR}/settings.env"
# For a changed upgrade or config, even a backend failure after the rename
# must restore the exact original file and never claim a successful restart.
for cb in upgrade_callback config_callback; do
    if TEST_FAIL=1 wizard_max_sessions=31 wizard_clear_startup=true \
        "${TMP}/broken/$cb" 2>"${TMP}/failed.err"; then
        echo "$cb ignored activation failure" >&2; exit 1
    fi
    cmp "${TMP}/saved-settings" "${TRIM_PKGVAR}/settings.env"
    if [[ "$cb" == upgrade_callback ]]; then
        grep -q "^NWT-U02：" "${TMP}/failed.err"
    else
        grep -q '已恢复' "${TMP}/failed.err"
    fi
done
# The second writer must wait until the failed transaction is fully rolled back.
gate="${TMP}/gate"
TEST_GATE="$gate" TEST_FAIL=1 wizard_max_sessions=31 "${TMP}/broken/config_callback" 2>/dev/null & first=$!
for _ in {1..200}; do [[ -e "$gate.entered" ]] && break; sleep .025; done
[[ -e "$gate.entered" ]]
backups=("${TRIM_PKGVAR}"/.settings-rollback.*)
[[ "${#backups[@]}" == 1 && -f "${backups[0]}" && "$(stat -c %a "${backups[0]}")" == 600 ]]
cmp "${TMP}/saved-settings" "${backups[0]}"
wizard_max_sessions=29 "${TMP}/broken/config_callback" & second=$!
touch "$gate.release"
if wait "$first"; then echo 'expected first transaction to fail' >&2; exit 1; fi
wait "$second"
[[ -z "$(find "${TRIM_PKGVAR}" -maxdepth 1 -name '.settings-*' -print -quit)" ]]
grep -qxF 'MAX_SESSIONS=29' "${TRIM_PKGVAR}/settings.env"
[[ "$(stat -c %a "${TRIM_PKGVAR}/settings.env")" == 600 ]]
# The no-op save must take the idempotent start path and preserve the settings inode.
inode="$(stat -c '%d:%i' "${TRIM_PKGVAR}/settings.env")"
wizard_max_sessions=29 "${TMP}/broken/config_callback"
[[ "$(tail -n1 "$TEST_TRACE")" == start && "$(stat -c '%d:%i' "${TRIM_PKGVAR}/settings.env")" == "$inode" ]]
# Legacy files need not be in our renderer's key order. Last-occurrence
# semantics, trailing whitespace in a command and an unterminated unknown
# line must be respected. Equivalent decimal and boolean spellings are a no-op.
cat > "${TRIM_PKGVAR}/settings.env" <<'LEGACY'
# legacy layout
DEFAULT_SHELL=/bin/bash
MAX_SESSIONS=11
STARTUP_COMMAND=old command
DEFAULT_CWD=/tmp/Project Space
STRICT_ADMIN=false
IDLE_MINUTES=0009
STARTUP_COMMAND=cmd --arg=value
MAX_SESSIONS=00029
STRICT_ADMIN=YES
SOCKET_MODE=660
LEGACY
printf 'TERMINAL_IDENTITY=%s:%s\n' "$(id -un)" "$(id -u)" >> "${TRIM_PKGVAR}/settings.env"
printf '%s' 'UNUSED_SETTING=keep exactly' >> "${TRIM_PKGVAR}/settings.env"
cp "${TRIM_PKGVAR}/settings.env" "${TMP}/legacy-ordered"
chmod 644 "${TRIM_PKGVAR}/settings.env"
inode="$(stat -c '%d:%i' "${TRIM_PKGVAR}/settings.env")"
wizard_default_cwd='/tmp/Project Space' wizard_startup_command='cmd --arg=value' \
    wizard_max_sessions=29 wizard_idle_minutes=9 wizard_strict_admin=true "${TMP}/broken/config_callback"
[[ "$(tail -n1 "$TEST_TRACE")" == start && "$(stat -c '%d:%i' "${TRIM_PKGVAR}/settings.env")" == "$inode" ]]
cmp "${TMP}/legacy-ordered" "${TRIM_PKGVAR}/settings.env"
[[ "$(stat -c %a "${TRIM_PKGVAR}/settings.env")" == 600 ]]
# Native fnOS config_init receives the OLD install form, including its
# single account-value field before the updated config answers are available.
# Neither ordinary stale fields nor stale ROOT consent may mutate settings.
"${TMP}/cmd/config_init"
for old_choice in ordinary root; do
    env -u wizard_account_name -u wizard_root_ack "wizard_account_mode=$old_choice" \
        wizard_account_value=ROOT "${TMP}/cmd/config_init"
    if env -u wizard_account_name -u wizard_root_ack "wizard_account_mode=$old_choice" \
        wizard_account_value=ROOT "${TMP}/cmd/config_callback" 2>/dev/null; then
        echo "config_callback accepted stale install account input" >&2; exit 1
    fi
    cmp "${TMP}/legacy-ordered" "${TRIM_PKGVAR}/settings.env"
done
# The final callback may send only an edited field: never clear unrelated
# commands or reset quotas when fields were not submitted.
"${TMP}/broken/config_callback"
cmp "${TMP}/legacy-ordered" "${TRIM_PKGVAR}/settings.env"
[[ "$(stat -c '%d:%i' "${TRIM_PKGVAR}/settings.env")" == "$inode" ]]
for key in wizard_default_shell wizard_default_cwd; do
    env "$key=" "${TMP}/cmd/config_init"
    if env "$key=" "${TMP}/cmd/config_callback" 2>/dev/null; then
        echo "config_callback accepted empty $key"; exit 1
    fi
done
# Change one field only, retaining the unknown lines, comments and relative
# positions. Update all copies of a changed key, so a cleared command is
# not retained in a shadowed duplicate.
wizard_default_cwd='/tmp/Project Space' wizard_startup_command='' \
    wizard_max_sessions=29 wizard_idle_minutes=9 wizard_strict_admin=true "${TMP}/broken/config_callback"
[[ "$(tail -n1 "$TEST_TRACE")" == restart ]]
sed 's/^STARTUP_COMMAND=.*/STARTUP_COMMAND=/' "${TMP}/legacy-ordered" > "${TMP}/expected-order"
printf '\n' >> "${TMP}/expected-order"
cmp "${TMP}/expected-order" "${TRIM_PKGVAR}/settings.env"
# No-op upgrade with duplicated shadow values must not force a restart either.
inode="$(stat -c '%d:%i' "${TRIM_PKGVAR}/settings.env")"
wizard_clear_startup=true "${TMP}/broken/upgrade_callback"
[[ "$(tail -n1 "$TEST_TRACE")" == start && "$(stat -c '%d:%i' "${TRIM_PKGVAR}/settings.env")" == "$inode" ]]
# A first-time config failure must restore an absent file (not leave empty data).
rm -- "${TRIM_PKGVAR}/settings.env"
if TEST_FAIL=1 "${TMP}/broken/config_callback" 2>/dev/null; then exit 1; fi
[[ ! -e "${TRIM_PKGVAR}/settings.env" ]]
cp "${TMP}/saved-settings" "${TRIM_PKGVAR}/settings.env"

# 升级向导默认必须保留用户设置：没主动勾选「清空 / 永不回收」时，
# 不能因为升级把 Issue #1 里填写的命令或会话回收时间悄悄改掉。
# fnOS accepts only string initValue and its switch control renders the
# string "false" as checked. Use explicit radio choices with exactly the same
# callback values; never silently preselect deletion or changed settings.
python3 - "${ROOT}/wizard/upgrade" "${ROOT}/wizard/uninstall" <<'PY_WIZARD'
import json
import sys
for path, expected in zip(sys.argv[1:], [
    {"wizard_clear_startup", "wizard_keep_sessions"}, {"wizard_delete_data"}
]):
    fields = {item.get("field"): item for step in json.load(open(path))
              for item in step["items"] if item.get("field") in expected}
    assert fields.keys() == expected, f"{path}: missing protected choices"
    for field, item in fields.items():
        assert item["type"] == "radio", (field, "explicit radio required")
        assert item["initValue"] == "false", (field, "must preserve by default")
        assert [option["value"] for option in item["options"]] == ["false", "true"], (
            field, "explicit preserve first, opt-in change second")
PY_WIZARD

sed -i 's/^IDLE_MINUTES=.*/IDLE_MINUTES=33/' "${TRIM_PKGVAR}/settings.env"
rm -f "${ARG_CAPTURE}"
bash "${TMP}/cmd/upgrade_callback"
expect_arg --startup-command "${saved_command}"
expect_arg --idle-minutes 33

rm -f "${ARG_CAPTURE}"
wizard_clear_startup=false wizard_keep_sessions=false bash "${TMP}/cmd/upgrade_callback"
expect_arg --startup-command "${saved_command}"
expect_arg --idle-minutes 33

rm -f "${ARG_CAPTURE}"
wizard_clear_startup=true wizard_keep_sessions=true bash "${TMP}/cmd/upgrade_callback"
expect_arg --startup-command ''
expect_arg --idle-minutes 0

# Opting to keep data must not remove anything. Opting to erase must remove
# even crash-left 0600 temporary files, but not adjacent files or symlink targets.
nonce=0123456789abcdef01234567
for name in ".ai-history-$nonce.tmp" ".ai-memory-$nonce.tmp" ".settings-rollback.abc123" \
            '.ai-history-user.tmp' '.ai-memory-0123.tmp' '.settings.personal'; do
    touch "${TRIM_PKGVAR}/$name"
done
ln -s "${TMP}/original" "${TRIM_PKGVAR}/.ai-history-1123456789abcdef01234567.tmp"
# Native App Center may retain only the post-removal callback; preserving
# data must not require the already removed target or sibling main script.
mkdir "${TMP}/post-removal"
cp "${TMP}/cmd/uninstall_callback" "${TMP}/post-removal/"
cp "${TRIM_PKGVAR}/settings.env" "${TMP}/before-uninstall"
mv "${TRIM_APPDEST}" "${TMP}/removed-target"
wizard_delete_data=false "${TMP}/post-removal/uninstall_callback"
cmp "${TRIM_PKGVAR}/settings.env" "${TMP}/before-uninstall"
[[ -f "${TRIM_PKGVAR}/.ai-memory-$nonce.tmp" && -f "${TRIM_PKGVAR}/settings.env" ]]
wizard_delete_data=true "${TMP}/cmd/uninstall_callback"
for name in ".ai-history-$nonce.tmp" ".ai-memory-$nonce.tmp" .settings-rollback.abc123 settings.env; do
    [[ ! -e "${TRIM_PKGVAR}/$name" ]]
done
[[ ! -L "${TRIM_PKGVAR}/.ai-history-1123456789abcdef01234567.tmp" ]]
grep -qxF 'unchanged-marker' "${TMP}/original"
for name in .ai-history-user.tmp .ai-memory-0123.tmp .settings.personal; do [[ -f "${TRIM_PKGVAR}/$name" ]]; done
printf 'Settings apply: no-op, failed apply rollback, concurrent forms and opt-in uninstall cleanup passed.\n'

printf 'Startup config: legacy values, fresh install, settings restart, upgrade keep/clear passed.\n'
