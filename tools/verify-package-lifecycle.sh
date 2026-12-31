#!/usr/bin/env bash
# Use only a disposable app layout and local Unix sockets. Supply an actual
# native nas-webterm binary, optionally the callbacks from the packaged variant.
set -euo pipefail
root="$(cd -- "$(dirname -- "$0")/.." && pwd)"
bin="${1:?usage: verify-package-lifecycle.sh <native binary> [staged cmd directory]}"
callbacks="${2:-${root}/cmd}"
app="$(sed -n 's/^APP_NAME="\([^"]*\)"$/\1/p' "$callbacks/main")"
case "$app" in nas-webterm|nas-webterm-ai) ;; *) echo 'Unexpected application name' >&2; exit 1 ;; esac
# fnOS users can have spaces in mounted storage paths. Keep paths well under the UDS limit.
lab="$(mktemp -d /tmp/wt-life.XXXXXXXX)"
layout="$lab/test volume/$app"
export TRIM_APPDEST="$layout/target" TRIM_PKGVAR="$layout/var" TRIM_PKGHOME="$layout/home"
unset NAS_WEBTERM_NO_SUPERVISE TRIM_TEMP_LOGFILE
mkdir -p "$TRIM_APPDEST/server" "$TRIM_APPDEST/ui" "$TRIM_PKGVAR" "$TRIM_PKGHOME" "$layout/cmd"
cp -a "$callbacks/." "$layout/cmd/"
install -m 755 "$bin" "$TRIM_APPDEST/server/nas-webterm"
touch "$TRIM_APPDEST/ui/index.html"
main="$layout/cmd/main"; sock="$TRIM_APPDEST/app.sock"; holder=''; sibling=''
cleanup() {
    "$main" stop >/dev/null 2>&1 || :
    if [[ -n "$holder" ]]; then kill "$holder" 2>/dev/null || :; wait "$holder" 2>/dev/null || :; fi
    if [[ -n "$sibling" ]]; then kill "$sibling" 2>/dev/null || :; wait "$sibling" 2>/dev/null || :; fi
    rm -rf -- "$lab"
}
trap cleanup EXIT
check_count=0
check() { "$@" || { printf 'Failed: %s\n' "$*" >&2; exit 1; }; (( ++check_count )); }

if (( EUID == 0 )); then
    export wizard_account_mode=root wizard_root_ack=ROOT
else
    export wizard_account_mode=ordinary wizard_account_name="$(id -un)"
fi
"$layout/cmd/install_init"; "$layout/cmd/install_callback"
# A competing startup must not tear down an instance established by the first request.
mkdir "$TRIM_PKGVAR/.start.lock"
"$main" start & first=$!
"$main" start & second=$!
sleep .4
rmdir "$TRIM_PKGVAR/.start.lock"
wait "$first"; wait "$second"
check "$main" status
pid="$(cat "$TRIM_PKGVAR/webterm.pid")"; sup="$(cat "$TRIM_PKGVAR/webterm.sup.pid")"
check test "$(grep -c 'supervisor: service started' "$TRIM_PKGVAR/info.log")" -eq 1
identity="$(stat -c '%d:%i' "$sock")"
"$layout/cmd/install_init"
"$layout/cmd/upgrade_callback"
"$layout/cmd/upgrade_callback"
# Opening and saving the unchanged settings form must not tear down terminal sessions.
settings_id="$(stat -c '%d:%i' "$TRIM_PKGVAR/settings.env")"
"$layout/cmd/config_callback"; "$layout/cmd/config_callback"
check test "$settings_id" = "$(stat -c '%d:%i' "$TRIM_PKGVAR/settings.env")"
check test "$(grep -c 'supervisor: service started' "$TRIM_PKGVAR/info.log")" -eq 1
check test "$pid:$sup:$identity" = "$(cat "$TRIM_PKGVAR/webterm.pid"):$(cat "$TRIM_PKGVAR/webterm.sup.pid"):$(stat -c '%d:%i' "$sock")"
check curl --silent --fail --output /dev/null --noproxy '*' --max-time 3 --unix-socket "$sock" "http://localhost/app/$app/api/healthz"
# The same executable can also host a diagnostic instance on a separate address.
# Package stop must not signal that successful independent instance.
"$TRIM_APPDEST/server/nas-webterm" --socket "$lab/diagnostic.sock" --gateway-prefix /diagnostic --ui-dir "$TRIM_APPDEST/ui" \
    --shell /bin/bash --cwd "$lab" > "$lab/diagnostic.log" 2>&1 &
sibling=$!
for _ in {1..60}; do [[ -S "$lab/diagnostic.sock" ]] && break; sleep .05; done
check test -S "$lab/diagnostic.sock"
"$main" stop
check test ! -e "$sock"
check kill -0 "$sibling"
check curl --silent --fail --output /dev/null --noproxy '*' --max-time 3 --unix-socket "$lab/diagnostic.sock" 'http://localhost/diagnostic/api/healthz'
kill "$sibling"; wait "$sibling"; sibling=''


# The package lifecycle is not the owner of arbitrary entries named 'app.sock'.
printf 'preserve me\n' > "$sock"
"$layout/cmd/install_init"; "$main" stop
check grep -qx 'preserve me' "$sock"
rc=0; NAS_WEBTERM_NO_SUPERVISE=1 timeout -k 1s 5s "$main" start || rc=$?
check test "$rc" -eq 1
check grep -qx 'preserve me' "$sock"
rm -- "$sock"
python3 - "$sock" <<'PY' &
import signal, socket, sys
with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as server:
    server.bind(sys.argv[1])
    server.listen()
    signal.pause()
PY
holder=$!
for _ in {1..40}; do [[ -S "$sock" ]] && break; sleep .05; done
check test -S "$sock"
identity="$(stat -c '%d:%i' "$sock")"
printf '%s' "$holder" > "$TRIM_PKGVAR/webterm.pid"
status=0; "$main" status || status=$?
check test "$status" -eq 3
"$main" stop
check kill -0 "$holder"
check test "$identity" = "$(stat -c '%d:%i' "$sock")"
rc=0; NAS_WEBTERM_NO_SUPERVISE=1 timeout -k 1s 5s "$main" start || rc=$?
check test "$rc" -eq 1
check test "$identity" = "$(stat -c '%d:%i' "$sock")"
# Once the foreign holder exits, its stale socket can be recovered by the real backend.
kill "$holder"; wait "$holder" 2>/dev/null || :; holder=''
"$main" start
check "$main" status
check curl --silent --fail --output /dev/null --noproxy '*' --max-time 3 --unix-socket "$sock" "http://localhost/app/$app/api/healthz"
echo "$app: $check_count lifecycle assertions passed"
