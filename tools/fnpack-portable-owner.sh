#!/usr/bin/env bash
# fnpack reads st_uid/st_gid directly (TAR_OPTIONS is ineffective). Run the
# official packer as namespace root, never sudo an arbitrary packer, mutate a
# signed FPK, or weaken the installed root launcher's ownership checks.
set -euo pipefail
[[ $# -ge 2 && "$2" == build && -x "$1" ]] || { echo 'Usage: fnpack-portable-owner.sh /path/to/fnpack build [options]' >&2; exit 2; }
if (( EUID == 0 )); then exec "$@"; fi
if command -v unshare >/dev/null && unshare --user --map-root-user true 2>/dev/null; then
    exec unshare --user --map-root-user -- "$@"
fi
# Some kernels disallow unprivileged user namespaces. PRoot translates stat
# syscalls without giving the build process host root. Header verification
# after fnpack remains mandatory whichever path ran.
if command -v proot >/dev/null && proot -0 true >/dev/null 2>&1; then
    exec proot -0 "$@"
fi
echo 'FPK packing needs an isolated builder with user namespaces (unshare -Ur), PRoot, or a root-owned staging tree in a disposable container. No unsafe package was published.' >&2
exit 1
