#!/usr/bin/env bash
set -euo pipefail
base="$(cd "$(dirname "$0")/.." && pwd)"; lab="$(mktemp -d /tmp/nwt-wizard.XXXXXXXX)"
trap 'rm -rf -- "$lab"' EXIT
export TRIM_APPDEST="$lab/nas-webterm/target" TRIM_PKGVAR="$lab/nas-webterm/var" TRIM_PKGHOME="$lab/nas-webterm/home"
mkdir -pm 700 "$TRIM_APPDEST" "$TRIM_PKGVAR" "$TRIM_PKGHOME"
mkdir "$lab/cmd"; cp "$base"/cmd/* "$lab/cmd/"; chmod +x "$lab"/cmd/*
deny() { if "$@" >"$lab/deny.log" 2>&1; then echo "unexpected success: $*" >&2; return 1; fi; }
# Legacy manual installer is now a usage notice, not a privileged way to
# unpack arbitrary files over a live volume or bypass App Center.
touch "$lab/untrusted.fpk"
if bash "$base/tools/install-fpk.sh" "$lab/untrusted.fpk" >"$lab/legacy.log" 2>&1; then
    echo "deprecated raw installer reported success" >&2; exit 1
else [[ "$?" == 2 ]]; fi
grep -Fq '手动安装' "$lab/legacy.log"
bash "$base/tools/install-fpk.sh" --help >/dev/null 2>&1
# Preflight can be invoked before destination links / wizard values exist.
unset wizard_account_value wizard_account_name wizard_root_ack wizard_account_mode
pre="$lab/before/nas-webterm"
TRIM_APPDEST="$pre/target" TRIM_PKGVAR="$pre/var" TRIM_PKGHOME="$pre/home" "$lab/cmd/install_init"
[[ ! -e "$lab/before" ]]
"$lab/cmd/install_init"
export TRIM_TEMP_LOGFILE="$lab/install-error.txt"
deny "$lab/cmd/install_callback"
grep -q '^NWT-I01' "$TRIM_TEMP_LOGFILE"
deny env wizard_account_mode=root wizard_account_value=bad-confirmation "$lab/cmd/install_callback"
grep -q '^NWT-I02' "$TRIM_TEMP_LOGFILE"; ! grep -q 'bad-confirmation' "$TRIM_TEMP_LOGFILE"
deny env wizard_account_mode=root wizard_account_value='' wizard_root_ack=ROOT "$lab/cmd/install_callback"
deny env wizard_account_mode=ordinary wizard_account_value='' wizard_account_name="$(id -un)" "$lab/cmd/install_callback"
deny env wizard_account_mode=ordinary wizard_account_value=ROOT "$lab/cmd/install_callback"
# A failure must not clobber a different file through a diagnostic hard/symlink.
printf 'preserved\n' >"$lab/stay"; rm -f "$TRIM_TEMP_LOGFILE"
ln -s "$lab/stay" "$TRIM_TEMP_LOGFILE"; deny "$lab/cmd/install_callback"; rm "$TRIM_TEMP_LOGFILE"
ln "$lab/stay" "$TRIM_TEMP_LOGFILE"; deny "$lab/cmd/install_callback"; rm "$TRIM_TEMP_LOGFILE"
grep -Fxq preserved "$lab/stay"; unset TRIM_TEMP_LOGFILE
deny env wizard_account_mode=root "$lab/cmd/install_callback"
deny env wizard_account_mode=ordinary wizard_account_name=root "$lab/cmd/install_callback"
deny env wizard_account_mode=ordinary wizard_account_name='nobody' "$lab/cmd/install_callback"
deny env wizard_account_mode=ordinary wizard_account_name='no/such/user' "$lab/cmd/install_callback"
# A forged upgrade flag outside a verified native handoff cannot bypass
# explicit fresh install account selection or create usable settings.
deny env TRIM_APP_STATUS=UPGRADE TRIM_OLD_APPVER=1.3.7 \
    wizard_account_mode=ordinary wizard_account_value="$(id -un)" "$lab/cmd/install_callback"
[[ ! -e "$TRIM_PKGVAR/settings.env" ]]
if (( EUID == 0 )); then opt=(wizard_account_mode=root wizard_account_value=ROOT); else opt=(wizard_account_mode=ordinary wizard_account_value="$(id -un)"); fi
# Reject malformed paths in the callback rather than accepting installation
# and failing only after the service tries to start.
for invalid in wizard_default_cwd=relative/path wizard_default_shell=bash; do
    deny env "${opt[@]}" "$invalid" "$lab/cmd/install_callback"
    grep -q 'NWT-I05' "$lab/deny.log"; [[ ! -e "$TRIM_PKGVAR/settings.env" ]]
done
env "${opt[@]}" "$lab/cmd/install_init"
env "${opt[@]}" "$lab/cmd/install_callback"
cfg="$TRIM_PKGVAR/settings.env"
grep -Fx "TERMINAL_IDENTITY=$(id -un):$(id -u)" "$cfg"
grep -Fqx 'DEFAULT_SHELL=@login' "$cfg"; grep -Fqx 'DEFAULT_CWD=~' "$cfg"
[[ "$(stat -c %a "$cfg")" == 600 ]]
# Startup is also called by upgrade/settings. Force a normal missing-binary
# error before adding the fixture and verify its public/private diagnostics.
export TRIM_TEMP_LOGFILE="$lab/start-failure.txt"
deny "$lab/cmd/main" start
grep -q '^NWT-S01' "$TRIM_TEMP_LOGFILE"
grep -q '程序文件缺失' "$TRIM_PKGVAR/info.log"
if grep -Fq "$TRIM_PKGVAR" "$TRIM_TEMP_LOGFILE"; then echo "unexpected private path in public diagnostic" >&2; exit 1; fi
mkdir "$lab/nonfile-output"
TRIM_TEMP_LOGFILE="$lab/nonfile-output" deny "$lab/cmd/main" start
[[ -d "$lab/nonfile-output" ]]
unset TRIM_TEMP_LOGFILE
# Test the actual start entry with a no-operation fixture. The only side effect
# of a successful fixture exec is a marker in this isolated temporary layout.
export NAS_WEBTERM_NO_SUPERVISE=1 ACCOUNT_FIXTURE_RAN="$lab/probe-ran"
bin="$TRIM_APPDEST/server"; exe="$bin/nas-webterm"
mkdir -p "$bin" "$TRIM_APPDEST/ui"; printf fixture > "$TRIM_APPDEST/ui/index.html"
printf '%s\n' '#!/bin/sh' ': > "$ACCOUNT_FIXTURE_RAN"' > "$exe"; chmod 755 "$exe"
arch="$(uname -m)"; case "$arch" in amd64) arch=x86_64;; arm64) arch=aarch64;; esac
preferred="$bin/nas-webterm-$arch"
ln -s "$exe" "$preferred"; deny "$lab/cmd/main" start; rm "$preferred"
ln "$exe" "$lab/second-binary-name"; deny "$lab/cmd/main" start; rm "$lab/second-binary-name"
for mode in 775 4755 2755; do
    chmod "$mode" "$exe"; deny "$lab/cmd/main" start
done
chmod 755 "$exe"; chmod 777 "$bin"; deny "$lab/cmd/main" start; chmod 755 "$bin"
mv "$bin" "$lab/alternate-server"; ln -s "$lab/alternate-server" "$bin"
deny "$lab/cmd/main" start; rm "$bin"; mv "$lab/alternate-server" "$bin"
if (( EUID == 0 )); then
    chown 65534 "$exe"; deny "$lab/cmd/main" start; chown 0 "$exe"
fi
[[ ! -e "$ACCOUNT_FIXTURE_RAN" ]]; "$lab/cmd/main" start; [[ -e "$ACCOUNT_FIXTURE_RAN" ]]
ln "$cfg" "$lab/linked"; deny "$lab/cmd/main" __check_paths; rm "$lab/linked"
mv "$cfg" "$lab/preserved"; ln -s "$lab/preserved" "$cfg"
deny "$lab/cmd/main" __check_paths; rm "$cfg"; cp "$lab/preserved" "$cfg"
chmod 777 "$TRIM_PKGVAR"; deny "$lab/cmd/main" __check_paths; chmod 700 "$TRIM_PKGVAR"
sed -i -E 's/^(TERMINAL_IDENTITY=).*/\1/' "$cfg"
deny env TRIM_OLD_APPVER=1.3.7 "$lab/cmd/upgrade_callback"
grep -Fqx 'TERMINAL_IDENTITY=' "$cfg"
sed -i '/^TERMINAL_IDENTITY=/d' "$cfg"
deny env TRIM_OLD_APPVER=1.3.8 "$lab/cmd/upgrade_callback"
deny "$lab/cmd/upgrade_callback"
! grep -q '^TERMINAL_IDENTITY=' "$cfg"
echo 'PASS: real install callbacks; ordinary/root explicit choice, known account + UID pin, private file/dir policy, no credential fallback on corruption.'
