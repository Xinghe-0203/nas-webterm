#!/usr/bin/env bash
# Offline release gate. Run as an ordinary user on a disposable native Linux
# runner. Both arguments must be trusted local builds or verified, published
# FPKs: the callbacks/binaries inside them WILL be executed. No fnOS needed.
set -euo pipefail
if (( $# != 2 )); then echo "usage: $0 <verified previous FPK> <candidate FPK>" >&2; exit 2; fi
if (( EUID == 0 )); then echo "Run on a disposable unprivileged Linux runner, not the NAS." >&2; exit 2; fi
old="$(realpath -e -- "$1")"; new="$(realpath -e -- "$2")"
lab="$(mktemp -d /tmp/wt-up.XXXXXXXX)"; umask 077
# Read names before deriving any path or ever invoking a callback.
metadata() { tar -xOzf "$1" manifest | awk -F '[[:space:]]*=[[:space:]]*' -v key="$2" '$1==key {print $2}'; }
app="$(metadata "$old" appname)"; old_ver="$(metadata "$old" version)"; new_ver="$(metadata "$new" version)"
cleanup() {
    set +e
    if [[ -v main && -x "$main" ]]; then "$main" stop >/dev/null 2>&1; fi
    rm -rf -- "$lab"
}
trap cleanup EXIT
trap 'printf "Upgrade check failed at line %s (stage: %s)\n" "$LINENO" "${phase:-metadata}" >&2' ERR
case "$app" in nas-webterm|nas-webterm-ai) ;; *) echo "unknown previous app" >&2; exit 2 ;; esac
[[ "$(metadata "$new" appname)" == "$app" && "$old_ver" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ &&
   "$new_ver" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ && "$old_ver" != "$new_ver" ]] ||
    { echo "need two distinct versions of the same release edition" >&2; exit 2; }
printf '%s\n' "$old_ver" "$new_ver" | LC_ALL=C sort -Vc || { echo "candidate is older" >&2; exit 2; }
layout="$lab/$app"
export TRIM_APPDEST="$layout/target" TRIM_PKGVAR="$layout/var" TRIM_PKGHOME="$layout/home"
export HOME="$TRIM_PKGHOME" TMPDIR="$lab/tmp"
# Old/new hooks get separately scoped wizard and version variables. A runner or
# a caller must not satisfy a required wizard or migration field by accident.
for k in ${!wizard_@}; do unset "$k"; done
unset NAS_WEBTERM_NO_SUPERVISE TRIM_APPVER TRIM_OLD_APPVER TRIM_TEMP_LOGFILE
mkdir -p "$TMPDIR" "$TRIM_PKGVAR" "$TRIM_PKGHOME"
cmd="$layout/cmd"; sock="$TRIM_APPDEST/app.sock"; main="$cmd/main"
stage() {
    mkdir -p "$TRIM_APPDEST"
    tar -xzf "$1" -C "$layout" cmd manifest config/privilege app.tgz
    tar -xzf "$layout/app.tgz" -C "$TRIM_APPDEST"
}
api() {
    curl --noproxy '*' --silent --show-error --fail --max-time 10 --unix-socket "$sock" \
         -H 'X-Trim-Isadmin: true' "http://localhost/app/$app/api/$1" "${@:2}"
}
field() { python3 -c 'import json,sys; print(json.load(sys.stdin)["data"][sys.argv[1]])' "$1"; }
assert_stage() {
    local version="$1" idle="$2" startup="$3" pid actual
    "$main" status
    pid="$(cat "$TRIM_PKGVAR/webterm.pid")"
    # Verify not only the manifest/version or PID file, but the live server executable.
    test "/proc/$pid/exe" -ef "$TRIM_APPDEST/server/nas-webterm-$(uname -m)"
    actual="$(api healthz | field version)"; [[ "$actual" == "$version" ]]
    [[ "$(api healthz | field pid)" == "$pid" ]]
    # The updated homepage must refer to the installed bundle, not a stale
    # hashed entry left by the old package or an unresolved base placeholder.
    curl --noproxy '*' -fsS --max-time 5 --unix-socket "$sock" \
        "http://localhost/app/$app/" -o "$lab/served.html"
    grep -Fq "data-fn-version=\"$version\"" "$lab/served.html"
    local asset
    asset="$(sed -n 's|.*src="/app/[^/]*/\(assets/index-[A-Za-z0-9_-]*\.js\)".*|\1|p' "$lab/served.html")"
    [[ -n "$asset" && -f "$TRIM_APPDEST/ui/$asset" ]]
    curl --noproxy '*' -fsS --max-time 5 --unix-socket "$sock" \
        "http://localhost/app/$app/$asset" | cmp - "$TRIM_APPDEST/ui/$asset"
    api config | python3 -c '
import json,sys
c=json.load(sys.stdin)["data"]
app, version, cwd, idle, startup = sys.argv[1:]
assert (c["appName"], c["version"], c["cwd"], c["shell"], c["maxSessions"],
        c["idleMinutes"], c["startupCommand"], c["aiEnabled"]) == (
        app, version, cwd, "/bin/sh", 5, int(idle), startup, app=="nas-webterm-ai"), c
' "$app" "$version" "$TRIM_PKGHOME" "$idle" "$startup"
    [[ "$(curl --noproxy '*' -sSo /dev/null -w '%{http_code}' --max-time 5 --unix-socket "$sock" \
        "http://localhost/app/$app/api/config")" == 403 ]]
}
session_pid() {
    api sessions -H 'Content-Type: application/json' -d '{}' | python3 -c '
import json,sys
item=json.load(sys.stdin)["data"]
assert item["alive"] and item["pid"] > 1 and item["cwd"]==sys.argv[1], item
print(item["pid"])
' "$TRIM_PKGHOME"
}
# A dead PTY/service can briefly be a zombie in a container without a proper init.
retired() { [[ ! -r /proc/$1/stat ]] || [[ "$(awk '{print $3}' "/proc/$1/stat" 2>/dev/null)" == Z ]]; }

phase="previous package startup"
stage "$old"
# 1.3.8 required answers early: seed a genuinely installed 1.3.8 using its
# own rules. The fresh-install gate separately verifies the candidate without
# wizard answers during install_init. 1.3.7 had no account selector at all.
previous_choice=()
if [[ "$old_ver" == 1.3.8 ]]; then
    previous_choice=(wizard_account_mode=ordinary "wizard_account_name=$(id -un)")
elif [[ "$old_ver" == 1.3.9 || "$old_ver" == 1.3.10 ]]; then
    previous_choice=(wizard_account_mode=ordinary "wizard_account_value=$(id -un)")
fi
env "${previous_choice[@]}" "$cmd/install_init"
env "${previous_choice[@]}" wizard_default_shell=/bin/sh wizard_default_cwd="$TRIM_PKGHOME" wizard_idle_minutes=9 \
wizard_max_sessions=5 wizard_strict_admin=true wizard_startup_command='export WT_FIXTURE=1' "$cmd/install_callback"
printf 'SOCKET_MODE=600\n' >> "$TRIM_PKGVAR/settings.env"
cp "$TRIM_PKGVAR/settings.env" "$lab/settings.before"
printf 'persistent home fixture\n' > "$TRIM_PKGHOME/keep.txt"
if [[ "$app" == nas-webterm-ai ]]; then
    # History is read-only in the UI. Seed a genuine historical data shape; do
    # not contact an external model to manufacture a conversation for this test.
    printf '%s\n' '[{"id":"upgrade-fixture","title":"保留会话","turns":[{"user":"测试","assistant":"已保存"}]}]' > "$TRIM_PKGVAR/ai-history.json"
fi
"$main" start; assert_stage "$old_ver" 9 'export WT_FIXTURE=1'
old_pid="$(cat "$TRIM_PKGVAR/webterm.pid")"
old_pty="$(session_pid)"; [[ -d /proc/$old_pty ]]
if [[ "$app" == nas-webterm-ai ]]; then
    api ai/config -H 'Content-Type: application/json' -d '{"enabled":false,"model":"migration-test","baseUrl":"http://127.0.0.1:1/v1","apiKey":"fixture-key-not-a-secret"}' >/dev/null
    api ai/memory -H 'Content-Type: application/json' -d '{"text":"回归验收"}' >/dev/null
    for f in ai.json ai-memory.md ai-history.json; do cp "$TRIM_PKGVAR/$f" "$lab/$f.before"; done
fi
# On fnOS 1.2.1202, App Center stops the running old service, then invokes
# upgrade_init from the *newly staged* FPK while old metadata, target, and
# persistent app data are still in place. Running the installed old hook
# here masked a real AI-edition upgrade failure. The temporary Linux layout
# models sequencing, not fnOS volume ACLs or the platform-assigned UID.
phase="package manager stops previous service"
"$main" stop
retired "$old_pid"; retired "$old_pty"; [[ ! -S "$sock" ]]
phase="candidate pre-upgrade hook against previous installation"
staged="$lab/manual-install/payload"
mkdir -p "$staged"
tar -xzf "$new" -C "$staged" cmd manifest config/privilege
cmp "$layout/manifest" <(tar -xOzf "$old" manifest)
cmp "$staged/manifest" <(tar -xOzf "$new" manifest)
[[ ! "$staged/cmd/main" -ef "$main" ]]
[[ -x "$TRIM_APPDEST/server/nas-webterm-$(uname -m)" ]]
upgrade_env=("TRIM_APPNAME=$app" TRIM_APP_STATUS=UPGRADE "TRIM_APPVER=$new_ver" "TRIM_OLD_APPVER=$old_ver")
env "${upgrade_env[@]}" "$staged/cmd/upgrade_init"
[[ ! -S "$sock" ]]
# Model the package manager replacing shipped files, not reinstalling in an
# empty var/home. Keep the old tree for debugging, but never run callbacks from it.
mv -- "$cmd" "$lab/old-cmd"; mv -- "$TRIM_APPDEST" "$lab/old-target"
phase="new package with old persistent data"
stage "$new"
# fnOS invokes the staged install_callback as part of the upgrade, too.
# A normal user cannot construct a *native* root-owned handoff in this
# fixture: copying UPGRADE variables alone must not authorize reinstall or
# overwrite old data. The positive native case is tested on fnOS separately.
if env "${upgrade_env[@]}" "$staged/cmd/install_callback" >"$lab/staged-install.log" 2>&1; then
    echo "A non-native upgrade unexpectedly bypassed the install confirmation." >&2; exit 1
fi
cmp "$lab/settings.before" "$TRIM_PKGVAR/settings.env"
[[ ! -S "$sock" ]]
env "${upgrade_env[@]}" "$cmd/upgrade_callback"
assert_stage "$new_ver" 9 'export WT_FIXTURE=1'
# One intentional migration: the fixed identity is the same OS user that ran
# the previous package. Other saved settings remain byte-for-byte identical.
grep -Fx "TERMINAL_IDENTITY=$(id -un):$(id -u)" "$TRIM_PKGVAR/settings.env"
if grep -q '^TERMINAL_IDENTITY=' "$lab/settings.before"; then
    cmp "$lab/settings.before" "$TRIM_PKGVAR/settings.env"
else
    grep -v '^TERMINAL_IDENTITY=' "$TRIM_PKGVAR/settings.env" | cmp "$lab/settings.before" -
fi
grep -qx 'persistent home fixture' "$TRIM_PKGHOME/keep.txt"
api sessions | python3 -c 'import json,sys; assert json.load(sys.stdin)["data"] == []'
if [[ "$app" == nas-webterm-ai ]]; then
    # v1.3.8 intentionally changes the shipped prompt from root-only to the
    # selected terminal account and persists the new read-only flag. Check the
    # EXACT old/new factory prompt hashes and every other setting (including
    # the actual API key) without logging secrets. History and memory remain
    # byte-identical. Any other migration must be explicitly qualified.
    python3 - "$lab/ai.json.before" "$TRIM_PKGVAR/ai.json" "$old_ver" "$new_ver" <<'PY_MIGRATE_AI'
import hashlib, json, sys
from pathlib import Path
before = json.loads(Path(sys.argv[1]).read_bytes())
after = json.loads(Path(sys.argv[2]).read_bytes())
if sys.argv[3] == "1.3.7":
    digest = lambda prompt: hashlib.sha256(prompt.encode("utf-8")).hexdigest()
    assert digest(before.pop("system_prompt")) == "9a1f791d9d93c273d89eefd2db2da29c9c1f9daf6304e14ac6eb851c9972b1cf", "unexpected old factory prompt"
    assert digest(after.pop("system_prompt")) == "dea81e916ed6dfba493c3ead356dab97e56278164e953adfe3e87e55c93f452b", "unexpected new factory prompt"
    assert "read_only" not in before and after.pop("read_only") is False, "new policy default"
    assert after == before, "an unrelated persisted AI field changed"
else:
    assert after == before, "unexpected AI config migration"
print("PASS: exact intentional factory-prompt/policy migration, all other AI settings including key preserved")
PY_MIGRATE_AI
    for f in ai-memory.md ai-history.json; do
        cmp "$lab/$f.before" "$TRIM_PKGVAR/$f"
    done
    for f in ai.json ai-memory.md ai-history.json; do
        [[ "$(stat -c %a "$TRIM_PKGVAR/$f")" == 600 ]]
    done
    api ai/config | python3 -c 'import json,sys; c=json.load(sys.stdin)["data"]; assert c["model"]=="migration-test" and c["hasKey"] and not c["enabled"] and not c.get("readOnly",False) and "apiKey" not in c'
    api ai/memory | python3 -c 'import json,sys; assert json.load(sys.stdin)["data"]["text"].strip()=="回归验收"'
    api ai/history/upgrade-fixture | python3 -c 'import json,sys; assert json.load(sys.stdin)["data"]["turns"][0]["assistant"]=="已保存"'
fi
# Explicit migration options should take effect exactly once. A callback retry
# after opening a terminal in the updated app must not tear it down again.
phase="explicit migration and retry"
wizard_clear_startup=true wizard_keep_sessions=true "$cmd/upgrade_callback"
assert_stage "$new_ver" 0 ''
new_pid="$(cat "$TRIM_PKGVAR/webterm.pid")"; new_pty="$(session_pid)"
wizard_clear_startup=true wizard_keep_sessions=true "$cmd/upgrade_callback"
[[ "$new_pid" == "$(cat "$TRIM_PKGVAR/webterm.pid")" ]]
api sessions | python3 -c 'import json,sys; assert any(s["pid"]==int(sys.argv[1]) and s["alive"] for s in json.load(sys.stdin)["data"])' "$new_pty"
"$main" stop
retired "$new_pid"; retired "$new_pty"; [[ ! -S "$sock" ]]
printf 'PASS: %s packaged Linux upgrade %s -> %s; real binaries/PTY, settings, data, retry and shutdown.\n' "$app" "$old_ver" "$new_ver"
