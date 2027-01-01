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
    tar --owner=0 --group=0 --numeric-owner -czf "$2" -- *
)

bash "$root/tools/verify-fpk.sh" "$package" "$arch" > "$lab/valid.log" 2>&1 ||
    { cat "$lab/valid.log" >&2; exit 1; }
echo 'PASS: intact package'
# Test the trusted artifact, not copied source callbacks; retain archive
# metadata, split preflight/field submission, and exercise the packaged PTY.
case "$arch" in
    "both"|"$(uname -m)") bash "$root/tools/install-sim.sh" "$package" ;;
esac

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

# The AI and ordinary editions must have independent declared package
# accounts. A wrong outer privilege declaration leaves app.tgz's checksum
# unchanged, yet is unsafe/incompatible with the root ownership checks.
cp "$lab/manifest.original" "$lab/archive/manifest"
cp "$lab/archive/config/privilege" "$lab/privilege.original"
python3 - "$lab/archive/config/privilege" <<'PY_BAD_PRIVILEGE'
import json
import pathlib
import sys
p = pathlib.Path(sys.argv[1])
data = json.loads(p.read_text())
wrong = "nas-webterm-ai" if data["username"] == "nas-webterm" else "nas-webterm"
data["username"] = data["groupname"] = wrong
p.write_text(json.dumps(data))
PY_BAD_PRIVILEGE
make_archive "$lab/archive" "$lab/bad-privilege.fpk"
if bash "$root/tools/verify-fpk.sh" "$lab/bad-privilege.fpk" "$arch" > "$lab/privilege.log" 2>&1 ||
    ! grep -q 'wrong edition package identity' "$lab/privilege.log"; then
    cat "$lab/privilege.log" >&2; exit 1
fi
echo 'PASS: cross-edition package privilege rejected without changing payload checksum'
cp "$lab/privilege.original" "$lab/archive/config/privilege"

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
    # Hosted build-only job, isolated runner, no checkout credentials. Test
    # the exact native archive as root under its original numeric uid/gid.
    # Unlike the unprivileged tar run, root extraction preserves owner IDs.
    # Use only a controlled /bin/sh in a disposable private fixture. Do not
    # inherit runner tokens, HOME, stable state, user config, or sudo groups in
    # the service. The selected Linux user's own groups are a platform fact;
    # this test verifies IDs/caps, not host-wide sandboxing.
    if (( EUID != 0 )); then
        sudo -n env -i PATH=/usr/bin:/bin HOME=/root LANG=C bash "$root/tools/install-sim.sh" "$package"
        sudo -n env -i PATH=/usr/bin:/bin HOME=/root LANG=C bash "$root/tools/install-sim.sh" "$package" --ordinary "$(id -un)"
    else
        echo 'Run GitHub package CI unprivileged with isolated sudo; will not skip root/ordinary split' >&2; exit 1
    fi
    # These earlier AI releases also used the plain edition's package UID.
    # Inspect exact pinned release metadata across both native upgrade phases;
    # never execute the historical binary or source its former settings.
    if [[ "$app" == nas-webterm-ai ]]; then
        while read -r sum filename; do
            [[ "$filename" =~ ^nas-webterm-ai-([0-9]+\.[0-9]+\.[0-9]+)\.fpk$ ]] || exit 1
            version="${BASH_REMATCH[1]}"
            case "$version" in 1.3.7|1.3.8) continue ;; esac # full tests below
            old="$lab/$filename"
            curl --proto '=https' --tlsv1.2 --retry 3 --max-time 120 -fsSL \
                "https://github.com/Xinghe-0203/nas-webterm/releases/download/v$version/$filename" -o "$old"
            printf '%s  %s\n' "$sum" "$old" | sha256sum -c -
            sudo -n env -i PATH=/usr/sbin:/usr/bin:/sbin:/bin HOME=/root LANG=C \
                bash "$root/tools/verify-fnos-legacy-upgrade.sh" "$old"
        done < "$root/tools/legacy-ai-archives.sha256"
    fi
    for version in 1.3.7 1.3.8 1.3.9 1.3.10; do
        case "$app:$version" in
            nas-webterm:1.3.7) old_sha=0d379080e73a7bb1dc346b4752fb8964548e94f0361576dfe59f708ad3f6efdb ;;
            nas-webterm-ai:1.3.7) old_sha=ac9087b62ca22fc23cc319143ea654fc3e96362623ca17b0c1a4ad72c40abaf2 ;;
            nas-webterm:1.3.8) old_sha=473bdbc4f762d33c379066b9ea87006cf13dbd2e767ef46b42347cb54ff6a737 ;;
            nas-webterm-ai:1.3.8) old_sha=58e19b36da55c1c8c3319dfd562dee062ccb529cad6493f09c8b8806534609ce ;;
            nas-webterm:1.3.9) old_sha=79616261bf8be46b1f9db3d8e5009f480aa3d3b998eda6713a6d6932926ae017 ;;
            nas-webterm-ai:1.3.9) old_sha=eb5f75adc7678f1bf0c174cffd2ffbcf917082c180092c511e5f6c2c74c1422b ;;
            nas-webterm:1.3.10) old_sha=bc0cdbcfd977750b503e2c5c10c2cb08692524de9dea348357642a2da1f0331b ;;
            nas-webterm-ai:1.3.10) old_sha=b1e65013da1607e6926307aee7e519ea84127f1acd5c5ba96d668e2fdae107a5 ;;
            *) echo "Unknown package or migration baseline: $app:$version" >&2; exit 1 ;;
        esac
        old="$lab/$app-$version.fpk"
        curl --proto '=https' --tlsv1.2 --retry 3 --max-time 120 -fsSL \
            "https://github.com/Xinghe-0203/nas-webterm/releases/download/v$version/$app-$version.fpk" -o "$old"
        printf '%s  %s\n' "$old_sha" "$old" | sha256sum -c -
        if [[ "$app" == nas-webterm-ai && ( "$version" == 1.3.7 || "$version" == 1.3.8 ) ]]; then
            sudo -n env -i PATH=/usr/sbin:/usr/bin:/sbin:/bin HOME=/root LANG=C \
                bash "$root/tools/verify-fnos-legacy-upgrade.sh" "$old"
        fi
        bash "$root/tools/verify-fpk-upgrade.sh" "$old" "$package"
    done
fi
