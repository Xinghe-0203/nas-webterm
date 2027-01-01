#!/bin/bash
# A disposable Linux CI guest, NOT a user's NAS. Creates a dedicated system
# account named for the package, performs native acceptance, then removes it.
# Usage: sudo env NWT_DISPOSABLE_LINUX=1 bash tools/verify-store-lifecycle.sh STAGING plain|ai
set -Eeuo pipefail
export PATH=/usr/sbin:/usr/bin:/sbin:/bin
[[ ${NWT_DISPOSABLE_LINUX:-} == 1 && $EUID == 0 ]] || { echo 'Requires an explicitly disposable Linux CI guest with root for fixture setup only.' >&2; exit 2; }
stage=$(realpath "${1:?staged store directory}"); edition=${2:?plain or ai}
case "$edition" in plain) app=nas-webterm;; ai) app=nas-webterm-ai;; *) exit 2;; esac
[[ -r "$stage/config/privilege" && -d "$stage/app/server" ]] || exit 2
python3 - "$stage/config/privilege" "$app" <<'PY'
import json,sys
assert json.load(open(sys.argv[1]))=={"defaults":{"run-as":"package"},"username":sys.argv[2],"groupname":sys.argv[2]}
PY
if getent passwd "$app" >/dev/null || getent group "$app" >/dev/null || [[ -e "/var/apps/$app" || -d /usr/trim ]]; then
    echo 'Refusing to touch an existing user, installation, or fnOS host.' >&2; exit 2
fi
v="/vol$((100000000 + RANDOM * 32768 + RANDOM))"
mkdir -m 755 -- "$v" # fail rather than reusing any existing directory
var="$v/@appdata/$app"; dest="$v/@appcenter/$app"; cmd="$v/cmd"
state="$var/store-v1"; sock="$dest/app.sock"
created_user=0; created_group=0
cleanup() {
    local rc=$?; trap - EXIT
    if [[ $rc != 0 && -f "$state/info.log" && ! -L "$state/info.log" ]]; then
        # Synthetic accounts, no credentials, fixture-owned inputs only.
        echo "Disposable $edition fixture diagnostics (no user data):" >&2
        tail -n 15 -- "$state/info.log" >&2 || :
    fi
    if [[ $created_user == 1 ]]; then
        [[ ! -x "$cmd/main" || ! -d "$state" ]] || hook "$cmd/main" stop >/dev/null 2>&1 || :
        # Dedicated fixture UID with no prior sessions/accounts.
        pkill -TERM -u "$app" 2>/dev/null || :; sleep .2; pkill -KILL -u "$app" 2>/dev/null || :
        userdel "$app" 2>/dev/null || :
    fi
    [[ $created_group != 1 ]] || groupdel "$app" 2>/dev/null || :
    [[ $v =~ ^/vol[0-9]+$ ]] && rm -rf --one-file-system -- "$v"
    exit "$rc"
}
trap cleanup EXIT
groupadd --system "$app"; created_group=1
useradd --system --no-create-home --gid "$app" --home-dir /nonexistent --shell /usr/sbin/nologin "$app"; created_user=1
uid=$(id -u "$app"); gid=$(id -g "$app")
mkdir -m 755 "$v/@appdata" "$v/@appcenter"
cp -a -- "$stage/cmd" "$cmd"
hook() { runuser -u "$app" -- env -i PATH="$PATH" LANG=C.UTF-8 TRIM_APPNAME="$app" TRIM_USERNAME="$app" TRIM_UID="$uid" TRIM_GID="$gid" TRIM_GROUPNAME="$app" TRIM_PKGVAR="$var" TRIM_APPDEST="$dest" "$@"; }
deny() { if "$@"; then echo 'Expected rejection, got success' >&2; exit 1; fi; }
deny hook "TRIM_APPDEST=$v/@appcenter/not-this-package" "$cmd/install_init"
hook "$cmd/install_init"; [[ ! -e "$var" ]]
install -d -m 700 -o "$app" -g "$app" "$var"
install -d -m 755 -o "$app" -g "$app" "$dest"
cp -a -- "$stage"/app/* "$dest/"
# Root-owned files model the most conservative package asset owner. Keep the
# gateway target itself package-writable for the socket basename fnOS requires.
find "$dest" -mindepth 1 -exec chown root:root {} +
deny env TRIM_APPDEST="$dest" TRIM_PKGVAR="$var" "$cmd/install_callback"
printf 'legacy evidence\n' > "$var/settings.env"; chmod 600 "$var/settings.env"
deny hook "$cmd/install_init"; deny hook "$cmd/install_callback"; deny hook "$cmd/upgrade_init"
grep -qx 'legacy evidence' "$var/settings.env"; [[ ! -e "$state" ]]; rm "$var/settings.env"
deny hook TRIM_RUN_UID=0 "$cmd/install_callback"
deny hook wizard_account_mode=root wizard_account_value=ROOT "$cmd/install_callback"
deny hook wizard_idle_minutes=not-a-number "$cmd/install_callback"; [[ ! -e "$state" ]]
hook "$cmd/install_callback"; hook "$cmd/install_callback"
[[ $(stat -c '%u:%a' "$state" "$state/home" | sort -u) == "$uid:700" ]]
[[ $(stat -c '%u:%a' "$state/profile") == "$uid:600" ]]
deny hook wizard_max_sessions=65 "$cmd/config_callback"
[[ $(cat "$state/limits") == '60 8' ]]
printf 'ignore\n' > "$v/root-only"; chmod 600 "$v/root-only"
ln -s "$v/root-only" "$state/info.log"; deny hook "$cmd/main" start
grep -qx ignore "$v/root-only"; rm "$state/info.log"
# If app-center did not provision a writable socket directory, fail visibly;
# never grant mode bits, silently open TCP, or elevate a package runtime.
chown root:root "$dest"; deny hook "$cmd/main" start; [[ $(stat -c %u:%a -- "$dest") == 0:755 ]]
chown "$app:$app" "$dest"
hook TRIM_API_TOKEN=fixture-not-for-pty "$cmd/main" start; hook "$cmd/main" status; hook "$cmd/main" start
base="http://localhost/app/$app"
request() { curl --noproxy '*' -fsS --max-time 6 --unix-socket "$sock" -H 'X-Trim-Isadmin: true' -H 'X-Nas-Webterm-Client: 1' "$@"; }
request "$base/api/healthz" | python3 -c 'import json,sys;assert json.load(sys.stdin)["data"]["version"]'
deny hook curl --noproxy '*' -fsS --max-time 2 --unix-socket "$sock" -H 'X-Trim-Isadmin: true' "$base/api/config"
[[ $(curl --noproxy '*' -sS -o /dev/null -w '%{http_code}' --unix-socket "$sock" -H 'X-Trim-Isadmin: false' "$base/api/config") == 403 ]]
# Exercise a benign command through a real PTY, not only the HTTP allocation.
# The sibling test file is intentionally owned by the dedicated account, so an
# unconfined program could write it by ordinary DAC. Landlock must not allow it.
hook /bin/sh -c 'printf original > "$1"' -- "$state/readonly-fixture"
body=$(python3 - <<'PY_BODY'
import json
print(json.dumps({"cmd":"""printf '%s\\n' "$USER" > "$HOME/pty-probe"; (printf changed > "$HOME/../readonly-fixture") 2>/dev/null || :; test -z "${TRIM_API_TOKEN-}" && printf done > "$HOME/pty-finished" """}))
PY_BODY
)
# Ubuntu 22.04 ships curl 7.81; --json was added in 7.82. Explicit
# request/accept media types preserve exactly the same REST request.
pid=$(request -H 'Content-Type: application/json' -H 'Accept: application/json' --data-binary "$body" "$base/api/sessions" | python3 -c 'import json,sys;d=json.load(sys.stdin)["data"];assert d["alive"];print(d["pid"])')
for ((try=0;try<100;try++)); do [[ -f "$state/home/pty-finished" ]] && break; sleep .1; done
[[ -f "$state/home/pty-finished" && $(cat -- "$state/home/pty-probe") == "$app" && $(cat -- "$state/readonly-fixture") == original ]]
read -r daemon _ < "$state/service.pid"
python3 - "$uid" "$gid" "$daemon" "$pid" <<'PY'
from pathlib import Path
import sys
uid,gid,*pids=map(int,sys.argv[1:])
for pid in pids:
 s=dict(x.split(":",1) for x in Path(f"/proc/{pid}/status").read_text().splitlines())
 for k,identity in (("Uid",uid),("Gid",gid)): assert set(map(int,s[k].split()))=={identity},k
 assert set(map(int,s["Groups"].split())) <= {gid}
 assert int(s["NoNewPrivs"])==1
 for k in ("CapEff","CapPrm","CapAmb"): assert int(s[k],16)==0
PY
hook wizard_idle_minutes=2 wizard_max_sessions=3 "$cmd/config_callback"
hook "$cmd/main" status; [[ $(cat "$state/limits") == '2 3' ]]
read -r next _ < "$state/service.pid"; [[ $next != "$daemon" ]]
hook wizard_idle_minutes=2 wizard_max_sessions=3 "$cmd/config_callback"
read -r again _ < "$state/service.pid"; [[ $again == "$next" ]]
# Mark a fixture-owned local note and ensure lifecycle never claims legacy data.
hook /bin/sh -c 'printf retained > "$1"' -- "$state/home/keep"
hook "$cmd/upgrade_init"; hook "$cmd/upgrade_callback"; hook "$cmd/main" start
hook "$cmd/uninstall_init"; hook "$cmd/uninstall_callback"
rc=0; hook "$cmd/main" status || rc=$?
[[ $rc == 3 && -f "$state/home/keep" && $(cat "$state/limits") == '2 3' ]]
hook "$cmd/install_callback"; [[ -f "$state/home/keep" && $(cat "$state/limits") == '2 3' ]]
# The post-uninstall hook is retained separately by fnOS in some flows;
# simulate cleanup of programs/data/uid mappings, never recreate anything.
mkdir "$v/post-cleanup-hook"
cp -- "$cmd/uninstall_callback" "$v/post-cleanup-hook/uninstall_callback"
absent="$v/no-longer-installed"
env -i PATH="$PATH" TRIM_PKGVAR="$absent/var" TRIM_APPDEST="$absent/target" "$v/post-cleanup-hook/uninstall_callback"
[[ ! -e "$absent" ]]
echo "PASS: $app package-only Linux fixture, native nonroot service and PTY, root peer + admin flag, no capabilities, limits/restart/upgrade/retention. Not official App Center/signature acceptance."
