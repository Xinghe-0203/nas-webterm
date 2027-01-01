#!/usr/bin/env bash
# Exact official unsigned packer used by the store candidate CI; private
# signing is deliberately a different machine and workflow.
set -euo pipefail
[[ $# == 1 && ! -e "$1" && ! -L "$1" ]] || { echo 'Specify a new destination for fnpack.' >&2; exit 2; }
case "$(uname -m)" in
  x86_64) arch=amd64; digest=54b97fa7b70968c4d05c79840f5daeff508957d0bb2062fdb0376d00d9615c93 ;;
  aarch64|arm64) arch=arm; digest=775b2e15ac8ad8b98bbcc534e7a285b3a09074eb2ffc96aea4ed2a2dccc6ba03 ;;
  *) echo 'Unsupported fnpack host architecture' >&2; exit 2 ;;
esac
tmp="$(mktemp -- "$(dirname "$1")/.fnpack.XXXXXXXX")"; trap 'rm -f -- "$tmp"' EXIT
curl --proto '=https' --tlsv1.2 --max-time 90 --retry 3 -fsSL "https://static2.fnnas.com/fnpack/fnpack-1.2.3-linux-$arch" -o "$tmp"
printf '%s  %s\n' "$digest" "$tmp" | sha256sum -c - >/dev/null
chmod 755 "$tmp"; ln -T -- "$tmp" "$1"
