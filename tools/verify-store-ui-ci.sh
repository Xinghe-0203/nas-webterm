#!/usr/bin/env bash
# UI-only transport harness. Production store binaries intentionally prohibit
# TCP; their real Unix gateway/PTY policy is tested by verify-store-lifecycle.sh.
# The CI runs this as a nonprivileged user inside a loopback-only net namespace.
set -euo pipefail
umask 077
[[ $EUID != 0 && $# == 6 ]] || { echo 'Usage (non-root): PYTHON CHROME TEST_HTTP_RUNTIME PLAIN_UI AI_UI SCREENSHOTS' >&2; exit 2; }
py=$1; test -x "$py"; chrome=$(realpath -e "$2"); harness=$(realpath -e "$3")
plain=$(realpath -e "$4"); ai=$(realpath -e "$5"); screenshots=$(realpath -m "$6")
here=$(cd "$(dirname "$0")" && pwd -P)
[[ "$("$harness" --print-profile)" == NWT_MANUAL_PROFILE_1 ]] || { echo 'Expected isolated developer-mode HTTP test transport, not production store launcher.' >&2; exit 2; }
lab=$(mktemp -d); procs=()
cleanup() {
    local rc=$?
    trap - EXIT
    for child in "${procs[@]}"; do kill -TERM "$child" 2>/dev/null || :; done
    for child in "${procs[@]}"; do wait "$child" 2>/dev/null || :; done
    rm -rf -- "$lab"
    exit "$rc"
}
trap cleanup EXIT
# Fixed loopback ports inside the CI job's isolated net namespace.
for ed in plain ai; do
    if [[ "$ed" == plain ]]; then app=nas-webterm; name=Nas终端; port=19862; ui="$plain"; opts=(--no-ai)
    else app=nas-webterm-ai; name='Nas终端 AI'; port=19863; ui="$ai"; opts=(--ai-config "$lab/$ed/ai.json"); fi
    grep -Fq 'name="nas-webterm-profile" content="store"' "$ui/index.html"
    for doc in terms.md privacy.md permissions.md THIRD_PARTY_NOTICES.md; do test -s "$ui/legal/$doc"; done
    mkdir "$lab/$ed"
    env -i HOME="$lab/$ed" TMPDIR="$lab/$ed" LANG=C.UTF-8 PATH=/usr/bin:/bin TERM=xterm-256color \
      "$harness" --host 127.0.0.1 --port "$port" --require-admin false --ui-dir "$ui" \
      --gateway-prefix "/app/$app" --app-name "$app" --display-name "$name" --shell /bin/bash --cwd "$lab/$ed" \
      "${opts[@]}" > "$lab/$ed/log" 2>&1 &
    child=$!; procs+=("$child")
    if ! curl --noproxy '*' -fsS --retry 10 --retry-connrefused --retry-delay 1 --max-time 2 \
        "http://127.0.0.1:$port/app/$app/api/healthz" >/dev/null; then
        tail -20 "$lab/$ed/log" >&2; exit 1
    fi
    kill -0 "$child"
done
mkdir -p "$lab/browser" "$lab/cache"
env -i PATH=/usr/bin:/bin HOME="$lab/browser" XDG_CACHE_HOME="$lab/cache" LANG=C.UTF-8 \
    "$py" "$here/verify-store-ui.py" --chromium "$chrome" \
    --plain http://127.0.0.1:19862/app/nas-webterm/ --ai http://127.0.0.1:19863/app/nas-webterm-ai/ \
    --screenshots "$screenshots"
test -s "$screenshots/store-access-desktop.png"; test -s "$screenshots/store-model-mobile.png"
