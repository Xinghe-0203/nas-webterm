#!/bin/bash
# Exercise the fnOS callbacks and lifecycle entry point with an argv-only server.
set -euo pipefail

ROOT="$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)"
TMP="$(mktemp -d)"
trap 'rm -rf -- "${TMP}"' EXIT
export TRIM_APPDEST="${TMP}/nas-webterm/target"
export TRIM_PKGVAR="${TMP}/nas-webterm/var"
export TRIM_PKGHOME="${TMP}/nas-webterm/home"
export NAS_WEBTERM_NO_SUPERVISE=1
export ARG_CAPTURE="${TMP}/server-argv"
mkdir -p "${TRIM_APPDEST}"/{server,ui} "${TRIM_PKGVAR}" "${TRIM_PKGHOME}"
mkdir "${TMP}/cmd"
# Match the executable permissions assigned by build.sh during packaging.
install -m 755 "${ROOT}/cmd/"{main,save_settings,install_callback,config_init,config_callback,upgrade_callback} "${TMP}/cmd/"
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
bash "${TMP}/cmd/main" start
expect_arg --startup-command 'example --mode=read-only'
expect_arg --cwd '/tmp/Project Space'
expect_arg --idle-minutes 7
expect_arg --max-sessions 12
expect_arg --require-admin false
expect_arg --socket-mode 660

# A fresh install also writes a complete command with arguments.
install_command='example --profile "fresh install"'
wizard_startup_command="${install_command}" bash "${TMP}/cmd/install_callback"
rm -f "${ARG_CAPTURE}"
bash "${TMP}/cmd/main" start
expect_arg --startup-command "${install_command}"

# The settings callback restarts the application; check the exact argument it passes.
saved_command='example "two words" path\with\slashes key=value'
rm -f "${ARG_CAPTURE}"
wizard_startup_command="${saved_command}" bash "${TMP}/cmd/config_callback"
expect_arg --startup-command "${saved_command}"

expect_arg --socket-mode 660
cp "${TRIM_PKGVAR}/settings.env" "${TMP}/saved-settings"
rm -f "${ARG_CAPTURE}"
if wizard_startup_command=$'first line\nsecond line' bash "${TMP}/cmd/config_callback"; then
    echo "multiline setting unexpectedly saved" >&2
    exit 1
fi
cmp "${TMP}/saved-settings" "${TRIM_PKGVAR}/settings.env"
[[ ! -e "${ARG_CAPTURE}" ]]

# Both phases reject invalid settings, including values too large for shell arithmetic.
for pair in 'wizard_idle_minutes=10081' 'wizard_idle_minutes=9999999999999999999999999' \
            'wizard_max_sessions=65' 'wizard_max_sessions=0' 'wizard_max_sessions=2:3' \
            'wizard_strict_admin=invalid'; do
    for callback in config_init install_callback config_callback; do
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
install -m 755 "${ROOT}/cmd/upgrade_callback" "${TMP}/broken/upgrade_callback"
printf '#!/bin/bash\n[[ "$1" == __check_paths ]] && exit 0\nexit 7\n' > "${TMP}/broken/main"
chmod 755 "${TMP}/broken/main"
if bash "${TMP}/broken/upgrade_callback" 2>"${TMP}/upgrade.err"; then
    echo "failed backend launch was reported as a successful upgrade" >&2; exit 1
fi
[[ -s "${TMP}/upgrade.err" && ! -e "${ARG_CAPTURE}" ]]

# 升级向导默认必须保留用户设置：没主动勾选「清空 / 永不回收」时，
# 不能因为升级把 Issue #1 里填写的命令或会话回收时间悄悄改掉。
for field in wizard_clear_startup wizard_keep_sessions; do
    grep -A 2 "\"field\": \"${field}\"" "${ROOT}/wizard/upgrade" |
        grep -q '"initValue": "false"' ||
        { echo "upgrade wizard ${field} must default to false" >&2; exit 1; }
done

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

printf 'Startup config: legacy values, fresh install, settings restart, upgrade keep/clear passed.\n'
