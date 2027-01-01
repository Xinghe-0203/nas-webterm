#!/usr/bin/env bash
# Offline, owner-operated fnOS developer signing of trusted, already qualified
# staging trees. No account login, new private key, certificate import or upload.
set -euo pipefail
umask 077
if (( $# != 5 )); then
  echo 'Usage: package-fnos-signed.sh DIST_DIR NEW_OUT_DIR SIGNING_FNPACK PRIVATE_KEY DEVELOPER_CERT' >&2; exit 2
fi
root="$(cd "$(dirname "$0")/.." && pwd -P)"
dist="$(realpath -e -- "$1")"; out="$(realpath -m -- "$2")"
fnpack="$(realpath -e -- "$3")"; key="$(realpath -e -- "$4")"; cert="$(realpath -e -- "$5")"
[[ ! -L "$4" && -f "$key" && -O "$key" && -f "$cert" && -x "$fnpack" ]] ||
  { echo 'Need an executable fnpack and owner-held, non-symlink private-key file.' >&2; exit 2; }
[[ "$key" != "$root"/* && "$key" != "$dist"/* && "$cert" != "$root"/* && "$cert" != "$dist"/* ]] ||
  { echo 'Keep signing materials outside the checkout and staging trees.' >&2; exit 2; }
perm="$(stat -c '%a' -- "$key")"
(( (8#$perm & 077) == 0 )) || { echo 'Restrict private key to the owner before signing.' >&2; exit 2; }
[[ ! -e "$out" && ! -L "$out" && -d "$(dirname "$out")" ]] || { echo 'Output directory must be new.' >&2; exit 2; }
help="$("$fnpack" build --help)"
[[ "$help" == *--key* && "$help" == *--cert* ]] || { echo 'This fnpack does not advertise explicit signing.' >&2; exit 2; }
# The isolated work dir contains only known app fields. Never pack dist/*/src,
# private credentials, stray exports, or the whole repository.
lab="$(mktemp -d -- "$(dirname "$out")/.nwt-sign.XXXXXXXX")"; trap 'rm -rf -- "$lab"' EXIT
mkdir "$lab/out"
for variant in plain ai; do
  app=nas-webterm; [[ "$variant" == plain ]] || app=nas-webterm-ai
  dir="$lab/$variant"; mkdir "$dir"
  for item in manifest app cmd config wizard ICON.PNG ICON_256.PNG LICENSE; do
    itempath="$dist/$variant/$item"
    [[ -e "$itempath" && ! -L "$dist/$variant" && ! -L "$itempath" ]] ||
      { echo "Missing/indirect staged asset: $variant/$item" >&2; exit 1; }
    [[ -z "$(find "$itempath" ! -type f ! -type d -print -quit)" ]] ||
      { echo 'Unexpected symlink or special file in staging.' >&2; exit 1; }
    cp -rp -- "$itempath" "$dir/$item"
  done
  appname="$(awk -F '[[:space:]]*=[[:space:]]*' '$1=="appname" {print $2}' "$dir/manifest")"
  version="$(awk -F '[[:space:]]*=[[:space:]]*' '$1=="version" {print $2}' "$dir/manifest")"
  [[ "$appname" == "$app" && "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || exit 1
  (cd "$dir"; bash "$root/tools/fnpack-portable-owner.sh" "$fnpack" build --key "$key" --cert "$cert")
  pkg="$dir/$app.fpk"; file="$app-$version.fpk"
  # Check packaging and the exact embedded certificate. This is not a substitute
  # for fnOS checking revocation, package ownership, and signature at install.
  tar -tzf "$pkg" > "$lab/list"
  for meta in signature.json checksums.json developer.crt; do
    grep -Fxq "META-INF/$meta" "$lab/list" || { echo 'Missing fnOS signature metadata.' >&2; exit 1; }
  done
  tar -xOzf "$pkg" META-INF/developer.crt | openssl x509 -outform DER > "$lab/embedded.der"
  openssl x509 -in "$cert" -outform DER | cmp - "$lab/embedded.der"
  bash "$root/tools/verify-fpk.sh" "$pkg" both
  cp -- "$pkg" "$lab/out/$file"
  (cd "$lab/out"; sha256sum "$file" > "$file.sha256")
done
# -T prevents treating a concurrently created output as a target directory.
# No overwrite, even if another release builder finishes in between.
mkdir -- "$out" || exit 1
if ! cp -- "$lab/out/"* "$out/"; then echo 'Copy incomplete; do not publish this directory.' >&2; exit 1; fi
printf '%s\n' 'Signed package files created. Owner must test fnOS installation and platform certificate acceptance before submission.'
