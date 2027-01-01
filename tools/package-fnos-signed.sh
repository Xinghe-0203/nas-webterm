#!/usr/bin/env bash
# Owner-operated only. Never send a developer key to a CI job or Dot.
set -euo pipefail
umask 077
[[ -z "${CI:-}${GITHUB_ACTIONS:-}" ]] || { echo 'Signing on CI is not supported.' >&2; exit 2; }
if (( $# != 5 )); then
  echo 'Usage: package-fnos-signed.sh UNSIGNED_STORE_FPK NEW_OUTPUT_DIR OFFICIAL_SIGNING_FNPACK PRIVATE_KEY DEVELOPER_CERT' >&2; exit 2
fi
root="$(cd "$(dirname "$0")/.." && pwd -P)"
[[ ! -L "$1" && ! -L "$4" && ! -L "$5" ]] || { echo 'Indirect candidate or signing materials rejected.' >&2; exit 2; }
pkg="$(realpath -e -- "$1")"; out="$(realpath -m -- "$2")"; tool="$(realpath -e -- "$3")"
key="$(realpath -e -- "$4")"; cert="$(realpath -e -- "$5")"
[[ -f "$pkg" && -x "$tool" && -f "$key" && -O "$key" && -f "$cert" && "$key" != "$cert" ]] || exit 2
for p in "$key" "$cert"; do
  [[ "$p" != "$root"/* && "$p" != "$out"/* && "$(dirname "$p")" != "$(dirname "$pkg")" ]] ||
    { echo 'Keep private signing material outside the repository and package/artifact directories.' >&2; exit 2; }
done
perm="$(stat -c '%a' -- "$key")"
(( (8#$perm & 077) == 0 )) || { echo 'Restrict the private key to its owner (0600).' >&2; exit 2; }
[[ ! -e "$out" && ! -L "$2" && -d "$(dirname "$out")" ]] || { echo 'Output directory must be new.' >&2; exit 2; }
name="$(basename -- "$pkg")"
[[ "$name" =~ ^(nas-webterm(-ai)?)-[0-9]+\.[0-9]+\.[0-9]+-store-(x86_64|aarch64)-unsigned\.fpk$ ]] || {
  echo 'Refusing a manual, universal, already signed or renamed candidate.' >&2; exit 2; }
app="${BASH_REMATCH[1]}"
signed="${name%-unsigned.fpk}-signed.fpk"
help="$("$tool" build --help)"
[[ "$help" == *--key* && "$help" == *--cert* ]] || { echo 'Official fnpack must support explicit --key and --cert.' >&2; exit 2; }
lab="$(mktemp -d -- "$(dirname "$out")/.nwt-sign.XXXXXXXX")"; trap 'rm -rf -- "$lab"' EXIT
# Snapshot the exact candidate once, check trusted control files against this
# checkout, then unpack only the bounded/allowlisted contents. No rebuild.
cp -- "$pkg" "$lab/$name"; pkg="$lab/$name"
python3 "$root/tools/store-package.py" unpack-for-signing "$pkg" "$lab/app"
(cd "$lab/app"; umask 022; bash "$root/tools/fnpack-portable-owner.sh" "$tool" build --key "$key" --cert "$cert")
mkdir "$lab/result"
mv -- "$lab/app/$app.fpk" "$lab/result/$signed"
python3 "$root/tools/store-package.py" compare-signed "$pkg" "$lab/result/$signed"
tar -xOzf "$lab/result/$signed" META-INF/developer.crt | openssl x509 -outform DER > "$lab/embedded.der"
openssl x509 -in "$cert" -outform DER | cmp - "$lab/embedded.der"
(cd "$lab/result"; sha256sum "$signed" > "$signed.sha256")
# GNU mv -Tn may return 0 when (correctly) skipping an existing path; require
# the source to disappear before reporting this atomic promotion as success.
mv -Tn -- "$lab/result" "$out"; [[ ! -e "$lab/result" ]] || { echo 'Output directory appeared concurrently.' >&2; exit 1; }
echo "Signed file: $out/$signed. Verify actual fnOS certificate acceptance and installation before submitting."
