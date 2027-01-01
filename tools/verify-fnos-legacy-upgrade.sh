#!/usr/bin/env bash
# Native pre-upgrade ACL model on an isolated root CI host. Requires an exact
# public old AI FPK; never execute code from the old archive. Remap both app
# accounts in the *test-only* new launcher copy to existing system UIDs.
set -euo pipefail
(( EUID == 0 )) || { echo 'Run on disposable root Linux CI only.' >&2; exit 2; }
old="$(realpath -e -- "${1:?usage: verify-fnos-legacy-upgrade.sh <verified old AI FPK>}")"
base="$(CDPATH='' cd -- "$(dirname -- "$0")/.." && pwd)"
sha="$(sha256sum "$old" | cut -d ' ' -f1)"
asset="$(awk -v sum="$sha" '$1==sum {print $2}' "$base/tools/legacy-ai-archives.sha256")"
[[ "$asset" =~ ^nas-webterm-ai-([0-9]+\.[0-9]+\.[0-9]+)\.fpk$ ]] || {
    echo 'Unrecognized old official AI artifact' >&2; exit 2;
}
ver="${BASH_REMATCH[1]}"
lab="$(mktemp -d /tmp/nwt-legacy-acl.XXXXXXXX)"
sleeper=''
cleanup() {
    if [[ -n "$sleeper" ]]; then kill "$sleeper" 2>/dev/null || :; wait "$sleeper" 2>/dev/null || :; fi
    rm -rf -- "$lab"
}
trap cleanup EXIT
app=nas-webterm-ai
NWT_TEST_NEW_UID="$(id -u nobody)"
NWT_TEST_OLD_UID="$(id -u daemon)"
export NWT_TEST_NEW_UID NWT_TEST_OLD_UID
[[ "$NWT_TEST_NEW_UID" != "$NWT_TEST_OLD_UID" && "$NWT_TEST_OLD_UID" != 0 ]]
vol="$lab/vol1"
export TRIM_APPNAME="$app" TRIM_USERNAME="$app" TRIM_UID="$NWT_TEST_NEW_UID" TRIM_APP_STATUS=UPGRADE
export TRIM_RUN_UID=0 TRIM_RUN_GID=0 TRIM_OLD_APPVER="$ver"
export TRIM_APPDEST="$vol/@appcenter/$app" TRIM_PKGVAR="$vol/@appdata/$app" TRIM_PKGHOME="$vol/@apphome/$app"
registered="$lab/var/apps/$app"; staged="$lab/staged/cmd"
mkdir -p "$registered/cmd" "$registered/config" "$staged" "$lab/bin" "$lab/run" "$TRIM_APPDEST" "$TRIM_PKGVAR" "$TRIM_PKGHOME"
chmod 755 "$lab" "$lab/run" "$vol" "$lab/var" "$lab/var/apps" "$registered" "$registered/cmd" "$registered/config" "$vol/@appcenter" "$vol/@appdata" "$vol/@apphome"
ln -s "$TRIM_APPDEST" "$registered/target"; ln -s "$TRIM_PKGVAR" "$registered/var"; ln -s "$TRIM_PKGHOME" "$registered/home"
for name in manifest config/privilege cmd/main; do tar -xOzf "$old" "$name" > "$registered/$name"; done
chmod 644 "$registered/manifest" "$registered/config/privilege"; chmod 755 "$registered/cmd/main"
cp "$registered/manifest" "$lab/manifest.before"
cp "$base/cmd/"{main,upgrade_init,install_callback,write_appcenter_message} "$staged/"
sed -i -e "s|/var/apps/|$lab/var/apps/|g" -e "s|\^/vol|^$lab/vol|g" -e "s|/run/|$lab/run/|g" \
       -e "s|^APP_NAME=\"nas-webterm\"|APP_NAME=\"$app\"|" "$staged/main"
TRIM_APPVER="$(sed -n 's/^APP_VERSION="\([^"]*\)"$/\1/p' "$staged/main")"
export TRIM_APPVER
[[ "$TRIM_APPVER" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]
cat > "$lab/bin/id" <<'ID'
#!/bin/bash
case "$#:$*" in
    '2:-u nas-webterm-ai') printf '%s\n' "$NWT_TEST_NEW_UID" ;;
    '2:-u nas-webterm') printf '%s\n' "$NWT_TEST_OLD_UID" ;;
    *) exec /usr/bin/id "$@" ;;
esac
ID
chmod 755 "$lab/bin/id"
export PATH="$lab/bin:/usr/sbin:/usr/bin:/sbin:/bin"
old_acls() {
    setfacl -b "$TRIM_APPDEST" "$TRIM_PKGVAR"
    setfacl -m "u::rwx,u:$NWT_TEST_OLD_UID:rwx,g::r-x,o::r-x,m::rwx" "$TRIM_APPDEST"
    setfacl -m "u::rwx,u:$NWT_TEST_OLD_UID:rwx,g::---,o::---,m::rwx" "$TRIM_PKGVAR"
    [[ "$(stat -c %a "$TRIM_APPDEST")" == 775 && "$(stat -c %a "$TRIM_PKGVAR")" == 770 ]]
}
printf 'DEFAULT_SHELL=/bin/bash\nDEFAULT_CWD=/root\nSTARTUP_COMMAND=fixture only\n' > "$TRIM_PKGVAR/settings.env"
printf 'fixture history\n' > "$TRIM_PKGVAR/ai-history.json"
printf 'fixture memory\n' > "$TRIM_PKGVAR/ai-memory.md"
chmod 600 "$TRIM_PKGVAR/"{settings.env,ai-history.json,ai-memory.md}
(cd "$TRIM_PKGVAR" && sha256sum settings.env ai-history.json ai-memory.md) > "$lab/data.sha"
unchanged() { (cd "$TRIM_PKGVAR" && sha256sum -c --status "$lab/data.sha"); }
deny() {
    if "$staged/upgrade_init" > "$lab/deny.log" 2>&1; then
        echo 'unsafe legacy upgrade unexpectedly accepted' >&2; exit 1
    fi
    unchanged
}
old_acls
chmod 000 "$vol" # measured root-only native volume root
# Legacy ACL must never be accepted by a normal startup/config path.
if "$staged/main" __check_paths > "$lab/deny.log" 2>&1; then exit 1; fi
[[ "$(stat -c %a "$TRIM_PKGVAR")" == 770 ]]
if TRIM_APP_STATUS=INSTALL "$staged/upgrade_init" > "$lab/deny.log" 2>&1; then exit 1; fi
unchanged
[[ "$(stat -c %a "$TRIM_PKGVAR")" == 770 ]]
# A different old version or unknown registered metadata cannot grant the
# legacy shared-account exception. No state bytes or permissions are changed.
printf '\n' >> "$registered/manifest"; deny
[[ "$(stat -c %a "$TRIM_PKGVAR")" == 770 ]]
cp "$lab/manifest.before" "$registered/manifest"
if TRIM_OLD_APPVER=0.0.0 "$staged/upgrade_init" > "$lab/deny.log" 2>&1; then exit 1; fi
unchanged
touch "$TRIM_APPDEST/app.sock"; deny
grep -q 'NWT-U12' "$lab/deny.log"
[[ -f "$TRIM_APPDEST/app.sock" ]]
rm "$TRIM_APPDEST/app.sock"
# Closing the listener leaves the Unix socket inode behind. Refuse without
# labelling it a running process and without deleting the user's evidence.
python3 -c 'import socket,sys; s=socket.socket(socket.AF_UNIX); s.bind(sys.argv[1]); s.close()' "$TRIM_APPDEST/app.sock"
deny
grep -q 'NWT-U11' "$lab/deny.log"
[[ -S "$TRIM_APPDEST/app.sock" ]]
[[ "$(stat -c %a "$TRIM_PKGVAR")" == 770 ]]
rm "$TRIM_APPDEST/app.sock"
# Exact still-live service argv is refusal evidence, not an invitation to
# signal it from the new staged launcher. No short wall-clock timeout: a
# slow/emulated guest can take longer than 20s to validate the old metadata.
# Both the success path and EXIT trap terminate this disposable fixture.
bash -c 'exec -a "$1" python3 -c "import signal; signal.pause()" --socket "$2"' _ \
    "$TRIM_APPDEST/server/nas-webterm-x86_64" "$TRIM_APPDEST/app.sock" & sleeper=$!
for _ in {1..100}; do
    argv=()
    mapfile -d '' -t argv < "/proc/$sleeper/cmdline" || :
    if [[ "${argv[0]-}" == "$TRIM_APPDEST/server/nas-webterm-x86_64" ]]; then break; fi
    sleep .02
done
[[ "${argv[0]-}" == "$TRIM_APPDEST/server/nas-webterm-x86_64" ]]
deny; grep -q NWT-U13 "$lab/deny.log"; kill -0 "$sleeper"
kill "$sleeper"; wait "$sleeper" || :; sleeper=''
setfacl -m u:424242:rwx "$TRIM_PKGVAR"; deny
[[ "$(stat -c %a "$TRIM_PKGVAR")" == 770 ]]
old_acls
setfacl -m "u:$NWT_TEST_OLD_UID:rw-" "$TRIM_PKGVAR/settings.env"; deny
chmod 600 "$TRIM_PKGVAR/settings.env"
old_acls
"$staged/upgrade_init"
[[ "$(stat -c %a "$TRIM_APPDEST")" == 755 && "$(stat -c %a "$TRIM_PKGVAR")" == 700 ]]
unchanged
# Real fnOS rollback may persist exactly the old+new UID named ACL on var.
# A normal startup must still reject it; only the verified legacy prehook
# may reduce that exact union to its root-private effective mask.
old_acls
setfacl -m "u:$NWT_TEST_NEW_UID:rwx" "$TRIM_PKGVAR"
if "$staged/main" __check_paths > "$lab/deny.log" 2>&1; then exit 1; fi
[[ "$(stat -c %a "$TRIM_PKGVAR")" == 770 ]]
"$staged/upgrade_init"
[[ "$(stat -c %a "$TRIM_APPDEST")" == 755 && "$(stat -c %a "$TRIM_PKGVAR")" == 700 ]]
unchanged
[[ ! -e "$registered/cmd/payload.sha256" ]]
# The new launcher must still refuse to treat old program files as trusted
# new payload (no new digest list exists yet).
if "$staged/main" __check_install_paths > "$lab/deny.log" 2>&1; then exit 1; fi
unchanged
# Simulate the measured EXTRA staged install_callback phase AFTER new
# metadata/payload apply. App Center restores current-account write on target
# and old+new named ACL on var, even after the prehook narrowed them.
proof="$lab/run/$app-upgrade/proof-v1"
[[ "$(stat -c '%u:%g:%a' "${proof%/*}")" == 0:0:700 &&
   "$(stat -c '%u:%g:%h:%a' "$proof")" == 0:0:1:600 ]]
! grep -q 'fixture only' "$proof"
cp "$proof" "$lab/proof.before"
printf 'appname = %s\nversion = %s\n' "$app" "$TRIM_APPVER" > "$registered/manifest"
cp "$staged/main" "$registered/cmd/main"
mkdir -p "$TRIM_APPDEST/server" "$TRIM_APPDEST/ui"
printf 'new immutable backend bytes\n' > "$TRIM_APPDEST/server/nas-webterm-$(uname -m)"
printf 'new immutable UI bytes\n' > "$TRIM_APPDEST/ui/index.html"
(cd "$TRIM_APPDEST" && find server ui -type f -print0 | LC_ALL=C sort -z | xargs -0 sha256sum --) > "$registered/cmd/payload.sha256"
post_acls() {
    setfacl -Rb "$TRIM_APPDEST"
    setfacl -Rm "u::rwx,u:$NWT_TEST_NEW_UID:rwx,g::r-x,o::r-x,m::rwx" "$TRIM_APPDEST"
    setfacl -b "$TRIM_PKGVAR"
    setfacl -m "u::rwx,u:$NWT_TEST_OLD_UID:rwx,u:$NWT_TEST_NEW_UID:rwx,g::---,o::---,m::rwx" "$TRIM_PKGVAR"
    chmod 700 "$TRIM_PKGVAR/"{settings.env,ai-history.json,ai-memory.md}
}
post_acls
# A fresh/install-labelled operation cannot borrow the upgrade proof.
if TRIM_APP_STATUS=INSTALL "$staged/main" __check_upgrade_install > "$lab/deny.log" 2>&1; then exit 1; fi
# A root-private, but changed, settings file after apply must fail the proof,
# and the extra install hook cannot trust or overwrite its startup command.
cp "$TRIM_PKGVAR/settings.env" "$lab/settings.before"
printf 'changed after prehook\n' >> "$TRIM_PKGVAR/settings.env"
if "$staged/main" __check_upgrade_install > "$lab/deny.log" 2>&1; then exit 1; fi
grep -q 'changed after prehook' "$TRIM_PKGVAR/settings.env"
cat "$lab/settings.before" > "$TRIM_PKGVAR/settings.env"
post_acls
# A wrong prehook proof version is rejected before even the ACL mask changes.
sed -i '3s/.*/0.0.0/' "$proof"
if "$staged/main" __check_upgrade_install > "$lab/deny.log" 2>&1; then exit 1; fi
[[ "$(stat -c %a "$TRIM_PKGVAR")" == 770 ]]
cat "$lab/proof.before" > "$proof"
# Measured extra install phase and subsequent upgrade verifier both preserve
# all user file bytes. No fresh account selection or root fallback happens here.
# Run the real extra install hook (not a simulated wizard parse). No
# wizard account fields are given, precisely like the observed native upgrade.
"$staged/install_callback"
"$staged/main" __check_upgrade_paths
unchanged
[[ "$(stat -c %a "$TRIM_APPDEST")" == 755 && "$(stat -c %a "$TRIM_PKGVAR")" == 700 ]]
"$staged/main" __clear_upgrade_proof
[[ ! -e "$proof" ]]
unchanged
echo "PASS: public AI $ver exact old metadata, narrow legacy ACL proof across native upgrade, unchanged private state, no old payload trust."
