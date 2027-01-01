#!/usr/bin/env bash
# Reproduce ACLs measured from a disposable fnOS 1.2.1202 App Center install.
# This is a root-only synthetic Linux test, never run against an actual NAS.
# The production script is copied with only its two absolute native path
# constants and app account remapped into this temporary fixture.
set -euo pipefail
if (( EUID != 0 )); then echo 'Run only as root in a disposable Linux CI runner.' >&2; exit 2; fi
command -v getfacl >/dev/null; command -v setfacl >/dev/null
base="$(CDPATH='' cd -- "$(dirname -- "$0")/.." && pwd)"
lab="$(mktemp -d /tmp/nwt-acl.XXXXXXXX)"
trap 'rm -rf -- "$lab"' EXIT
app=nobody; uid="$(id -u "$app")"
export TRIM_APPNAME="$app" TRIM_USERNAME="$app" TRIM_UID="$uid"
vol="$lab/vol1"
export TRIM_APPDEST="$vol/@appcenter/$app" TRIM_PKGVAR="$vol/@appdata/$app" TRIM_PKGHOME="$vol/@apphome/$app"
alias="$lab/var/apps/$app"
mkdir -p "$alias/cmd" "$TRIM_APPDEST/server" "$TRIM_APPDEST/ui/assets" "$TRIM_PKGVAR" "$TRIM_PKGHOME"
chmod 755 "$lab" "$vol" "$lab/var" "$lab/var/apps" "$alias" "$alias/cmd" "$vol/@appcenter" "$vol/@appdata" "$vol/@apphome"
ln -s "$TRIM_APPDEST" "$alias/target"; ln -s "$TRIM_PKGVAR" "$alias/var"; ln -s "$TRIM_PKGHOME" "$alias/home"
main="$alias/cmd/main"; cp "$base/cmd/main" "$main"
# The test prefix is not configurable in the shipped launcher. Remapping only
# a disposable copy avoids creating real /vol1 or /var/apps paths on the runner.
sed -i -e "s|/var/apps/|$lab/var/apps/|g" -e "s|\^/vol|^$lab/vol|g" -e "s|^APP_NAME=\"nas-webterm\"|APP_NAME=\"$app\"|" "$main"
binary="$TRIM_APPDEST/server/nas-webterm-$(uname -m)"
printf 'fixture executable\n' > "$binary"
printf 'fixture html\n' > "$TRIM_APPDEST/ui/index.html"
printf 'fixture script\n' > "$TRIM_APPDEST/ui/assets/index-a-b.js"
chmod 755 "$binary"; chmod 644 "$TRIM_APPDEST/ui/index.html" "$TRIM_APPDEST/ui/assets/index-a-b.js"
(cd "$TRIM_APPDEST" && find server ui -type f -print0 | LC_ALL=C sort -z | xargs -0 sha256sum --) > "$alias/cmd/payload.sha256"
setfacl -Rm "u::rwx,u:$uid:rwx,g::r-x,o::r-x,m::rwx" "$TRIM_APPDEST"
setfacl -m "u:$uid:rwx,g::---,o::---,m::rwx" "$TRIM_PKGVAR"

# The native manager applies owner::rwx even to originally 0644 UI files.
# Assert the measured shape before testing; a different synthetic ACL is a
# fixture error, not grounds to weaken the production compatibility check.
[[ "$(stat -c %a "$TRIM_APPDEST/ui/index.html")" == 775 ]]
[[ "$(stat -c %a "$TRIM_PKGVAR")" == 770 ]]
chmod 000 "$vol" # exact native fnOS volume-root observation
check() { "$main" __check_install_paths; }
deny() {
    if check > "$lab/deny.log" 2>&1; then echo 'Expected failure, got a trusted payload' >&2; exit 1; fi
    grep -Eq '不安全|所有权/类型异常' "$lab/deny.log"
}
check
[[ "$(stat -c %a "$TRIM_APPDEST")" == 755 ]]
[[ "$(stat -c %a "$TRIM_PKGVAR")" == 700 ]]
[[ "$(stat -c %a "$binary")" == 755 ]]
[[ "$(stat -c %a "$TRIM_APPDEST/ui/index.html")" == 755 ]]
[[ "$(stat -c %a "$vol")" == 0 ]]
check
# Re-open only the synthetic ancestor to verify real DAC access is denied by
# the tightened leaf and payload ACLs even without the observed volume barrier.
chmod 755 "$vol"
runuser -u "$app" -- test ! -w "$TRIM_APPDEST"
runuser -u "$app" -- test ! -w "$binary"
runuser -u "$app" -- test ! -w "$TRIM_PKGVAR"
# Exact relative native links must resolve to the same canonical physical
# directories. A detour resolving to the same bytes is not an allowed spelling.
rm "$alias/target" "$alias/var"
ln -s "../../../vol1/@appcenter/$app" "$alias/target"
ln -s "../../../vol1/@appdata/$app" "$alias/var"
check
mkdir "$vol/@appcenter/detour"; rm "$alias/target"
ln -s "../../../vol1/@appcenter/detour/../$app" "$alias/target"; deny
rm "$alias/target"; ln -s "$TRIM_APPDEST" "$alias/target"
# Nonzero GIDs never authorize a writable or shared var, or an extra ACL.
# Only use root-owned entries with basic access ACLs and no special mode bits.
setfacl -b "$TRIM_APPDEST" "$TRIM_PKGVAR"; chmod 755 "$TRIM_APPDEST"; chmod 700 "$TRIM_PKGVAR"
chgrp "$uid" "$TRIM_APPDEST" "$TRIM_PKGVAR"; check
chmod 750 "$TRIM_PKGVAR"; deny; chmod 700 "$TRIM_PKGVAR"; check
setfacl -m "u:$uid:r-x" "$TRIM_APPDEST"; deny
setfacl -b "$TRIM_APPDEST"; chmod 755 "$TRIM_APPDEST"; check
chgrp 0 "$TRIM_APPDEST" "$TRIM_PKGVAR"
chmod 750 "$TRIM_PKGVAR"; check; [[ "$(stat -c %a -- "$TRIM_PKGVAR")" == 700 ]]
# Only hash-indexed root-owned regular UI assets may narrow exactly this
# nonexecutable ACL. A writable owning group, additional principal, an
# unexpected hard link or applying the UI exception to a binary is refused.
ui="$TRIM_APPDEST/ui/index.html"
setfacl -b "$ui"; chmod 644 "$ui"; setfacl -m "u:$uid:rw-" "$ui"
[[ "$(stat -c %a "$ui")" == 664 ]]; check
[[ "$(stat -c %a "$ui")" == 644 ]]; runuser -u "$app" -- test ! -w "$ui"
setfacl -b "$ui"; chmod 644 "$ui"; chgrp "$uid" "$ui"; check
chmod 664 "$ui"; deny
chmod 644 "$ui"; chgrp 0 "$ui"
setfacl -m "u:$uid:rw-,u:424242:r--" "$ui"; deny; setfacl -x u:424242 "$ui"
setfacl -m 'g::rw-' "$ui"; deny; setfacl -m 'g::r--' "$ui"; check
setfacl -b "$binary"; chmod 644 "$binary"; setfacl -m "u:$uid:rw-" "$binary"; deny
setfacl -b "$binary"; chmod 755 "$binary"; check
# Missing getfacl must not be interpreted as "no ACL": surface a fixed
# actionable code using the actual install_callback, without raw paths/data.
cp "$base/cmd/"{install_callback,save_settings,write_appcenter_message} "$alias/cmd/"
mkdir "$lab/no-acl-tools"
for tool in bash date dirname stat readlink realpath dd; do ln -s "$(command -v "$tool")" "$lab/no-acl-tools/$tool"; done
if PATH="$lab/no-acl-tools" TRIM_TEMP_LOGFILE="$lab/acl-missing.txt" wizard_account_mode=root wizard_account_value=ROOT "$alias/cmd/install_callback" >"$lab/no-acl.log" 2>&1; then
    echo 'missing ACL verifier was accepted' >&2; exit 1
fi
grep -q '^NWT-I07' "$lab/acl-missing.txt"
# No mismatch, extra files, hardlinks or symlinks can be accepted as root.
printf 'tampered\n' >> "$binary"; deny; printf 'fixture executable\n' > "$binary"
touch "$TRIM_APPDEST/ui/unknown.js"; deny; rm "$TRIM_APPDEST/ui/unknown.js"
ln "$binary" "$lab/second-name"; deny; rm "$lab/second-name"
mv "$TRIM_APPDEST/ui/index.html" "$lab/ui-original"; ln -s "$lab/ui-original" "$TRIM_APPDEST/ui/index.html"
deny; rm "$TRIM_APPDEST/ui/index.html"; mv "$lab/ui-original" "$TRIM_APPDEST/ui/index.html"
# A different named principal/default ACL must not be silently masked.

# A default ACL is unsafe even with a private-looking access mode.
setfacl -m "d:u:$uid:rwx,d:m:rwx" "$TRIM_PKGVAR"; deny
setfacl -k "$TRIM_PKGVAR"; check
setfacl -m "d:u:$uid:rwx,d:m:rwx" "$TRIM_APPDEST/ui/assets"; deny
setfacl -k "$TRIM_APPDEST/ui/assets"; check
setfacl -m "u:424242:rwx" "$binary"; deny
[[ "$(stat -c %a "$binary")" == 775 ]]; setfacl -x u:424242 "$binary"
setfacl -m "u:$uid:rwx" "$binary"; check
# Persisted settings that were writable by the package uid cannot be silently
# trusted or reinterpreted as root commands during an upgrade. Preserve bytes.
printf 'TERMINAL_IDENTITY=root:0\nSTARTUP_COMMAND=previous-configuration\n' > "$TRIM_PKGVAR/settings.env"
chmod 600 "$TRIM_PKGVAR/settings.env"
cp "$TRIM_PKGVAR/settings.env" "$lab/settings.before"
setfacl -m "u:$uid:rw-" "$TRIM_PKGVAR/settings.env"
deny
cmp "$TRIM_PKGVAR/settings.env" "$lab/settings.before"
chmod 600 "$TRIM_PKGVAR/settings.env"; check
# Same-directory startup flag or log symlink cannot truncate another file.
printf 'safe\n' > "$lab/protected"
ln -s "$lab/protected" "$TRIM_PKGVAR/webterm.stopping"; deny; rm "$TRIM_PKGVAR/webterm.stopping"
ln -s "$lab/protected" "$TRIM_PKGVAR/info.log.1"; deny; rm "$TRIM_PKGVAR/info.log.1"
grep -Fxq safe "$lab/protected"
# Wrong alias/volume cannot be normalized, even when named like this app.
mv "$alias/target" "$alias/saved-target"; ln -s "$TRIM_PKGVAR" "$alias/target"; deny
rm "$alias/target"; mv "$alias/saved-target" "$alias/target"; check
# Actual native post-removal layout: target and var/home/target aliases gone,
# cmd/main remains, physical appdata still root:root0700. Default preserve
# must not need main at all; explicit deletion only trusts this physical var.
cp "$base/cmd/uninstall_callback" "$alias/cmd/"
mkdir "$lab/post-callback"
cp "$base/cmd/uninstall_callback" "$lab/post-callback/"
mv "$TRIM_APPDEST" "$lab/removed-target"
rm "$alias/target" "$alias/var" "$alias/home"
cp "$TRIM_PKGVAR/settings.env" "$lab/before-removal"
printf 'retain unrelated file\n' > "$TRIM_PKGVAR/keep"
wizard_delete_data=false "$lab/post-callback/uninstall_callback"
cmp "$TRIM_PKGVAR/settings.env" "$lab/before-removal"
# Reject a writable remaining data directory rather than adapting its ACL
# after teardown or using a foreign/dangling alias.
chmod 770 "$TRIM_PKGVAR"
if wizard_delete_data=true "$alias/cmd/uninstall_callback" > "$lab/deny.log" 2>&1; then
    echo 'unsafe post-removal cleanup unexpectedly accepted' >&2; exit 1
fi
cmp "$TRIM_PKGVAR/settings.env" "$lab/before-removal"
chmod 700 "$TRIM_PKGVAR"
wizard_delete_data=true "$alias/cmd/uninstall_callback"
[[ ! -e "$TRIM_PKGVAR/settings.env" ]]
grep -Fxq 'retain unrelated file' "$TRIM_PKGVAR/keep"
echo 'PASS: native post-removal preserve and scoped explicit erase.'
echo 'PASS: native ACL shape, root-only runtime state, hash coverage, wrong aliases, tampered payloads, foreign ACLs and unsafe state links.'
