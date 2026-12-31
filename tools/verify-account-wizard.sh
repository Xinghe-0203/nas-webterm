#!/usr/bin/env bash
set -euo pipefail
base="$(cd "$(dirname "$0")/.." && pwd)"; lab="$(mktemp -d /tmp/nwt-wizard.XXXXXXXX)"
trap 'rm -rf -- "$lab"' EXIT
export TRIM_APPDEST="$lab/nas-webterm/target" TRIM_PKGVAR="$lab/nas-webterm/var" TRIM_PKGHOME="$lab/nas-webterm/home"
mkdir -pm 700 "$TRIM_APPDEST" "$TRIM_PKGVAR" "$TRIM_PKGHOME"
mkdir "$lab/cmd"; cp "$base"/cmd/* "$lab/cmd/"; chmod +x "$lab"/cmd/*
deny() { if "$@" >"$lab/deny.log" 2>&1; then echo "unexpected success: $*" >&2; return 1; fi; }
deny "$lab/cmd/install_init"
deny env wizard_account_mode=root "$lab/cmd/install_callback"
deny env wizard_account_mode=ordinary wizard_account_name=root "$lab/cmd/install_callback"
deny env wizard_account_mode=ordinary wizard_account_name='nobody' "$lab/cmd/install_callback"
deny env wizard_account_mode=ordinary wizard_account_name='no/such/user' "$lab/cmd/install_callback"
[[ ! -e "$TRIM_PKGVAR/settings.env" ]]
if (( EUID == 0 )); then opt=(wizard_account_mode=root wizard_root_ack=ROOT); else opt=(wizard_account_mode=ordinary wizard_account_name="$(id -un)"); fi
env "${opt[@]}" "$lab/cmd/install_init"
env "${opt[@]}" "$lab/cmd/install_callback"
cfg="$TRIM_PKGVAR/settings.env"
grep -Fx "TERMINAL_IDENTITY=$(id -un):$(id -u)" "$cfg"
grep -Fqx 'DEFAULT_SHELL=@login' "$cfg"; grep -Fqx 'DEFAULT_CWD=~' "$cfg"
[[ "$(stat -c %a "$cfg")" == 600 ]]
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
