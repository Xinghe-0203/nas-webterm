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
created_user=0; created_group=0; created_appusers=0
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
    [[ $created_appusers != 1 ]] || groupdel AppUsers 2>/dev/null || :
    [[ $v =~ ^/vol[0-9]+$ ]] && rm -rf --one-file-system -- "$v"
    exit "$rc"
}
trap cleanup EXIT
groupadd --system "$app"; created_group=1
if [[ ${NWT_STANDALONE_GROUP:-0} == 1 ]]; then
    run_group=$app
    useradd --system --no-create-home --gid "$app" --home-dir /nonexistent --shell /usr/sbin/nologin "$app"
else
    # Match the official fnOS VM's real package identity and named ACL layout.
    # Never reuse an existing shared system group on a non-disposable host.
    ! getent group AppUsers >/dev/null || { echo 'Refusing an existing AppUsers group' >&2; exit 2; }
    groupadd --system AppUsers; created_appusers=1; run_group=AppUsers
    useradd --system --no-create-home --gid AppUsers --groups "$app" --home-dir /nonexistent --shell /usr/sbin/nologin "$app"
fi
created_user=1
uid=$(id -u "$app"); app_gid=$(getent group "$app" | cut -d: -f3)
# The official run-as=package callback overrides NSS primary AppUsers and
# runs with package-specific real/effective GID and no other supplementary group.
gid=$app_gid; run_group=$app
mkdir -m 755 "$v/@appdata" "$v/@appcenter"
cp -a -- "$stage/cmd" "$cmd"
hook() { setpriv --reuid "$uid" --regid "$gid" --groups "$gid" -- env -i PATH="$PATH" LANG=C.UTF-8 TRIM_APPNAME="$app" TRIM_USERNAME="$app" TRIM_UID="$uid" TRIM_GID="$app_gid" TRIM_GROUPNAME="$app" TRIM_RUN_UID="$uid" TRIM_RUN_GID="$gid" TRIM_RUN_USERNAME="$app" TRIM_RUN_GROUPNAME="$run_group" TRIM_PKGVAR="$var" TRIM_APPDEST="$dest" "$@"; }
deny() { if "$@"; then echo 'Expected rejection, got success' >&2; exit 1; fi; }
deny hook "TRIM_APPDEST=$v/@appcenter/not-this-package" "$cmd/install_init"
hook "$cmd/install_init"; [[ ! -e "$var" ]]
install -d -m 700 -o "$uid" -g "$gid" "$var"
install -d -m 755 -o "$uid" -g "$gid" "$dest"
# Official store callbacks use package-owned paths with named application-
# user ACLs. Group mode bits are ACL masks, not group:: permissions.
setfacl -m "u:$uid:rwx" "$var" "$dest"
cp -a -- "$stage"/app/* "$dest/"
find "$dest" -mindepth 1 -exec chown "$uid:$gid" {} +
# Exercise a root-owned application asset too (platform ownership can vary).
setfacl -m "u:$uid:rwx" "$dest/server" "$dest/ui"
chown root:root "$dest/ui/index.html"
setfacl -m "u:$uid:rw-" "$dest/ui/index.html"
deny env TRIM_APPDEST="$dest" TRIM_PKGVAR="$var" "$cmd/install_callback"
deny hook TRIM_RUN_UID=0 "$cmd/install_callback"
deny hook TRIM_RUN_GID=0 "$cmd/install_callback"
deny hook TRIM_RUN_GROUPNAME=wheel "$cmd/install_callback"
# A writable ACL for another principal is not the platform's named app grant.
setfacl -m "g:$gid:rwx" "$var"
deny hook "$cmd/install_callback"; [[ ! -e "$state" ]]
setfacl -x "g:$gid" "$var"
setfacl -m 'd:g::rwx,d:o::rwx' "$var"
deny hook "$cmd/install_callback"; [[ ! -e "$state" ]]
setfacl -k "$var"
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
chown root:root "$dest"; setfacl -x "u:$uid" "$dest"; chmod 755 "$dest"; deny hook "$cmd/main" start; [[ $(stat -c %u:%a -- "$dest") == 0:755 ]]
setfacl -m "u:$uid:rwx" "$dest"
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
python3 - "$uid" "$gid" "$app_gid" "$daemon" "$pid" <<'PY'
from pathlib import Path
import sys
uid,gid,app_gid,*pids=map(int,sys.argv[1:])
for pid in pids:
 s=dict(x.split(":",1) for x in Path(f"/proc/{pid}/status").read_text().splitlines())
 for k,identity in (("Uid",uid),("Gid",gid)): assert set(map(int,s[k].split()))=={identity},k
 assert set(map(int,s["Groups"].split())) <= {gid,app_gid}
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
