#!/usr/bin/env bash
# Recheck a locally built FPK, then verify that two damaged copies are rejected.
set -euo pipefail
root="$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)"
package="${1:?usage: bash tools/verify-fpk-regression.sh <locally built FPK> [x86_64|aarch64|both]}"
arch="${2:-both}"
lab="$(mktemp -d)"
trap 'rm -rf -- "$lab"' EXIT
mkdir "$lab/archive" "$lab/ui-copy"

make_archive() (
    cd "$1"
    shopt -s dotglob nullglob
    tar -czf "$2" -- *
)

bash "$root/tools/verify-fpk.sh" "$package" "$arch" > "$lab/valid.log" 2>&1 ||
    { cat "$lab/valid.log" >&2; exit 1; }
echo 'PASS: intact package'

tar -xzf "$package" -C "$lab/archive"
cp "$lab/archive/manifest" "$lab/manifest.original"
sed -i 's/^checksum[[:space:]]*=.*/checksum=00000000000000000000000000000000/' "$lab/archive/manifest"
make_archive "$lab/archive" "$lab/bad-checksum.fpk"
if bash "$root/tools/verify-fpk.sh" "$lab/bad-checksum.fpk" "$arch" > "$lab/checksum.log" 2>&1 ||
    ! grep -Eq 'manifest checksum.*缺失或不匹配' "$lab/checksum.log"; then
    cat "$lab/checksum.log" >&2
    exit 1
fi
echo 'PASS: incorrect manifest checksum rejected'

tar -xzf "$lab/archive/app.tgz" -C "$lab/ui-copy"
rm "$lab/ui-copy/ui/index.html"
make_archive "$lab/ui-copy" "$lab/archive/app.tgz"
checksum="$(md5sum "$lab/archive/app.tgz" | awk '{ print $1 }')"
sed "s/^checksum[[:space:]]*=.*/checksum=$checksum/" "$lab/manifest.original" > "$lab/archive/manifest"
make_archive "$lab/archive" "$lab/missing-ui.fpk"
if bash "$root/tools/verify-fpk.sh" "$lab/missing-ui.fpk" "$arch" > "$lab/ui.log" 2>&1 ||
    ! grep -Eq 'ui/index.html 存在' "$lab/ui.log"; then
    cat "$lab/ui.log" >&2
    exit 1
fi
echo 'PASS: missing frontend entry rejected with a matching package checksum'

# Release CI also qualifies a real previous public release, rather than only
# re-running lifecycle callbacks against a fresh copy of the candidate.
# Pin both the immutable download path and the verified SHA-256. This is an
# unprivileged, isolated Linux package-layout test, not a fnOS App Center test.
if [[ "${GITHUB_ACTIONS:-}" == true && "$arch" == both ]]; then
    app="$(sed -n 's/^appname[[:space:]]*=[[:space:]]*//p' "$lab/manifest.original")"
    case "$app" in
        nas-webterm) old_sha=5684552ae5a36de30873db9979be6b7be76f7873b14c3706421e51c528c04a8b ;;
        nas-webterm-ai) old_sha=99f68f07c50d275b682974a049f8cbf8e6b5f6582c29c158e8b5d4145f1df30b ;;
        *) echo "Unknown package edition: $app" >&2; exit 1 ;;
    esac
    old="$lab/$app-1.3.6.fpk"
    curl --proto '=https' --tlsv1.2 --retry 3 --max-time 120 -fsSL \
        "https://github.com/Xinghe-0203/nas-webterm/releases/download/v1.3.6/$app-1.3.6.fpk" -o "$old"
    printf '%s  %s\n' "$old_sha" "$old" | sha256sum -c -
    bash "$root/tools/verify-fpk-upgrade.sh" "$old" "$package"
fi
