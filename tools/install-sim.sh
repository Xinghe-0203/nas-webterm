#!/usr/bin/env bash
# Run trusted FPK callbacks in an isolated Linux fixture. This is NOT fnOS App
# Center or a signature verifier. The build already verifies the archive.
set -euo pipefail
usage() { echo "usage: bash tools/install-sim.sh <trusted FPK> [--ordinary <existing test username>]" >&2; exit 2; }
if [[ $# == 1 ]]; then ordinary=''
elif [[ $# == 3 && $2 == --ordinary && -n $3 && $EUID == 0 ]]; then ordinary="$3"
else usage; fi
fpk="$1"
fpk="$(realpath -e -- "$fpk")"
app="$(tar -xOzf "$fpk" manifest | sed -n 's/^appname[[:space:]]*=[[:space:]]*//p')"
case "$app" in nas-webterm|nas-webterm-ai) ;; *) echo 'unexpected package identity' >&2; exit 2;; esac
lab="$(mktemp -d /tmp/wt-i.XXXXXXXX)"; umask 077
pkg="$lab/var/apps/$app"; vol="$lab/vol1"; mkdir -p "$pkg"
phase='staging metadata'; cleanup() {
    set +e
    if [[ -x "$pkg/cmd/main" && -e "$pkg/var/settings.env" ]]; then
        hook "$pkg/cmd/main" stop >/dev/null 2>&1
    fi
    # This fixture owns just this private layout; never signal PIDs from unrelated processes.
    rm -rf -- "$lab"
}
trap cleanup EXIT
set -E
trap 'printf "Installation regression failed at line %s (stage: %s)\n" "$LINENO" "$phase" >&2' ERR
tar -xzf "$fpk" -C "$pkg" manifest cmd wizard app.tgz
ver="$(sed -n 's/^version[[:space:]]*=[[:space:]]*//p' "$pkg/manifest")"
[[ "$ver" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]
# The preflight is allowed to run before the payload or app's var exists. In
# real installations fnOS links /var/apps/<app>/{target,etc,var,tmp,home} to
# individual per-volume areas. Exercise the links (including this early phase)
# and do not chmod, rewrite or substitute a lifecycle program from the checkout.
for pair in target:@appcenter var:@appdata home:@apphome tmp:@apptemp etc:@appconf; do
    leaf="${pair%:*}"; area="${pair#*:}"; mkdir -p "$vol/$area"
    ln -s "$vol/$area/$app" "$pkg/$leaf"
done
# Point the preflight at real volume locations (possibly missing leaves),
# then use the corresponding /var/apps aliases for subsequent calls. No
# globally inherited wizard answers, tokens, deployment settings or identity.
base_env=(PATH=/usr/bin:/bin LANG=C HOME="$lab" "TRIM_APPNAME=$app" "TRIM_APPVER=$ver")
early_env=(TRIM_APPDEST="$vol/@appcenter/$app" TRIM_PKGVAR="$vol/@appdata/$app" TRIM_PKGHOME="$vol/@apphome/$app")
late_env=(TRIM_APPDEST="$pkg/target" TRIM_PKGVAR="$pkg/var" TRIM_PKGHOME="$pkg/home"
          TRIM_PKGETC="$pkg/etc" TRIM_PKGTMP="$pkg/tmp")
hook() { env -i "${base_env[@]}" "${late_env[@]}" "$@"; }
phase='install_init before files, with no submitted wizard data'
env -i "${base_env[@]}" "${early_env[@]}" "$pkg/cmd/install_init"
[[ ! -e "$pkg/var/settings.env" && ! -e "$pkg/target/server" ]]
for dir in @appcenter @appdata @apphome @apptemp @appconf; do mkdir -p -- "$vol/$dir/$app"; done
tar -xzf "$pkg/app.tgz" -C "$pkg/target"
phase='invalid installation choices must not create a usable identity'
if hook "TRIM_TEMP_LOGFILE=$lab/appcenter-error" wizard_account_mode=root wizard_account_value='' "$pkg/cmd/install_callback" >"$lab/denied" 2>&1; then
    echo 'root without confirmation unexpectedly accepted' >&2; exit 1
fi
[[ ! -e "$pkg/var/settings.env" && ! -S "$pkg/target/app.sock" ]]
# Both packaged editions must include the shared diagnostic helper.
grep -q '^NWT-I02' "$lab/appcenter-error"
phase='install_callback receives explicitly submitted account choice'
python3 - "$pkg/wizard/install" <<'PY_FIELDS'
import json, sys
fields={item["field"] for page in json.load(open(sys.argv[1], encoding="utf-8")) for item in page["items"] if "field" in item}
assert {"wizard_account_mode", "wizard_account_value"} <= fields, "packaged wizard is missing submitted fields"
PY_FIELDS
cwd="$pkg/home"
if [[ -n "$ordinary" ]]; then
    user="$ordinary"; uid="$(id -u "$user")"; gid="$(id -g "$user")"
    [[ "$uid" =~ ^[0-9]+$ && "$uid" -ge 1000 && "$uid" -ne 65534 && "$gid" != 0 ]]
    choice=(wizard_account_mode=ordinary "wizard_account_value=$user")
    # Set permissions on synthetic ancestor mount points only. Never chmod/chown
    # or repair a packaged executable/dir before the root launcher checks it.
    chmod 711 "$lab" "$lab/var" "$lab/var/apps" "$pkg" "$vol" "$vol/@appcenter" "$vol/@appcenter/$app"
    cwd="$lab/ordinary"; install -d -m 700 -o "$uid" -g "$gid" "$cwd"
elif (( EUID == 0 )); then
    user=root; uid=0; gid=0; choice=(wizard_account_mode=root wizard_account_value=ROOT)
else
    user="$(id -un)"; uid="$EUID"; gid="$(id -g)"
    choice=(wizard_account_mode=ordinary "wizard_account_value=$user")
fi
hook "${choice[@]}" wizard_default_shell=/bin/sh "wizard_default_cwd=$cwd" wizard_max_sessions=2 "$pkg/cmd/install_callback"
grep -Fxq "TERMINAL_IDENTITY=$user:$uid" "$pkg/var/settings.env"
[[ "$(stat -c %a "$pkg/var/settings.env")" == 600 ]]
phase='real service start and administrator entry point'
hook "$pkg/cmd/main" start; hook "$pkg/cmd/main" status
socket="$pkg/target/app.sock"; base="http://localhost/app/$app"
request() {
    curl --noproxy '*' -fsS --max-time 8 --unix-socket "$socket" \
         -H 'X-Trim-Isadmin: true' -H 'X-Nas-Webterm-Client: 1' "$@"
}
request "$base/" | grep -F "data-fn-version=\"$ver\"" >/dev/null
request "$base/api/healthz" | python3 -c 'import json,sys; assert json.load(sys.stdin)["data"]["version"] == sys.argv[1]' "$ver"
[[ "$(curl --noproxy '*' -sSo /dev/null -w '%{http_code}' --max-time 5 --unix-socket "$socket" \
    -H 'X-Trim-Isadmin: false' "$base/api/config")" == 403 ]]
phase='create PTY and verify actual child account'
pid="$(request "$base/api/sessions" -H 'Content-Type: application/json' -d '{}' | python3 -c '
import json,sys
data=json.load(sys.stdin)["data"]; assert data["alive"] and data["pid"] > 1, data; print(data["pid"])
')"
python3 - "$pid" "$uid" "$gid" <<'PY_CREDS'
import pathlib, sys
pid, uid, gid = map(int,sys.argv[1:])
status = dict(line.split(":",1) for line in pathlib.Path(f"/proc/{pid}/status").read_text().splitlines())
for key, expected in [("Uid",uid),("Gid",gid)]:
    assert [int(x) for x in status[key].split()] == [expected]*4, f"{key} mismatch"
if uid != 0:
    assert int(status["NoNewPrivs"]) == 1
    for key in ["CapEff","CapPrm","CapAmb"]: assert int(status[key].strip(),16)==0, key
PY_CREDS
phase='stop, uninstall, selective data cleanup'
printf 'keep\n' > "$pkg/home/keep"
hook "$pkg/cmd/main" stop
rc=0; hook "$pkg/cmd/main" status || rc=$?; [[ $rc == 3 && ! -S "$socket" ]]
hook "$pkg/cmd/uninstall_init"
hook wizard_delete_data=false "$pkg/cmd/uninstall_callback"
[[ -f "$pkg/var/settings.env" && -f "$pkg/home/keep" ]]
hook wizard_delete_data=true "$pkg/cmd/uninstall_callback"
[[ ! -e "$pkg/var/settings.env" && -f "$pkg/home/keep" ]]
printf 'PASS: %s %s (service UID %s → shell UID %s) fresh staged callbacks, volume aliases, explicit identity, real protected service + PTY, stop and data choices (Linux simulation only).\n' "$app" "$ver" "$EUID" "$uid"
