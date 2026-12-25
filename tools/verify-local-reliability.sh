#!/usr/bin/env bash
# Linux integration: loopback only, no real provider credentials or open NAS terminal.
# Prerequisites: npm --prefix web ci; cargo build --locked --manifest-path rust/Cargo.toml
# Also requires Python 3.9+ for the scripted provider/PTY protocol matrix.
# Set CHROME_BIN if Chromium is not on PATH.
set -euo pipefail

ROOT="$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)"
cd "$ROOT"
BIN="${WT_BIN:-$ROOT/rust/target/debug/nas-webterm}"
[[ -x "$BIN" ]] || { echo "Run cargo build --locked --manifest-path rust/Cargo.toml first" >&2; exit 1; }
[[ -x web/node_modules/.bin/vite ]] || { echo "Run npm --prefix web ci first" >&2; exit 1; }

LAB="$(mktemp -d)"
umask 077
app_pid= mock_pid=
cleanup() {
    for pid in "$app_pid" "$mock_pid"; do
        if [[ -n "$pid" ]]; then
            kill -TERM "$pid" 2>/dev/null || true
            wait "$pid" 2>/dev/null || true
        fi
    done
    rm -rf -- "$LAB"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

read -r port mock_port < <(node --input-type=module <<'JS'
import { createServer } from 'node:net';
import { once } from 'node:events';
const sockets = await Promise.all(Array.from({ length: 2 }, async () => {
  const server = createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  return server;
}));
console.log(sockets.map(s => s.address().port).join(' '));
sockets.forEach(s => s.close());
JS
)
tag="nas-webterm-fixture-$$"
base="http://127.0.0.1:$port/app/nas-webterm"
mkdir "$LAB/home"
cat > "$LAB/ai.json" <<JSON
{"enabled":true,"apiKey":"fixture-not-a-secret","baseUrl":"http://127.0.0.1:$mock_port/v1","model":"deepseek-flash","reasoningEffort":"high","includeContext":false}
JSON

npm --prefix web run build -- --mode ai --outDir "$LAB/ui"
node tools/mock-ai.mjs --port "$mock_port" --slow --reasoning > "$LAB/mock.log" 2>&1 &
mock_pid=$!
env -i HOME="$LAB/home" PATH=/usr/local/bin:/usr/bin:/bin LANG=C.UTF-8 TMPDIR="$LAB" \
    "$BIN" --host 127.0.0.1 --port "$port" --ui-dir "$LAB/ui" \
    --gateway-prefix /app/nas-webterm --app-name "$tag" --shell /bin/bash \
    --cwd "$LAB/home" --ai-config "$LAB/ai.json" --require-admin false > "$LAB/app.log" 2>&1 &
app_pid=$!

ready=0
for _ in {1..50}; do
    kill -0 "$app_pid" && kill -0 "$mock_pid" || break
    if curl -fsS --max-time 1 "$base/api/healthz" 2>/dev/null | grep -Fq "\"app\":\"$tag\""; then
        ready=1
        break
    fi
    sleep 0.1
done
if [[ "$ready" -ne 1 ]]; then
    tail -25 "$LAB/app.log" "$LAB/mock.log" >&2
    exit 1
fi

# The production bundle must parse DEC/ANSI terminal mode queries before drawing.
timeout 35s node tools/verify-vt.mjs --url "$base/" --screenshot "$LAB"
timeout 80s node tools/verify-reconnect-browser.mjs --url "$base/"
timeout 25s node tools/verify-terminal-exit.mjs "$base/"
timeout 55s node tools/verify-websocket-heartbeat.mjs "$base/"
timeout 35s node tools/verify-agent-wait.mjs --url "$base/"
timeout 100s python3 tools/verify-agent-protocol.py "$BIN"

web/node_modules/.bin/esbuild web/tests/agent-transport.test.ts \
    --bundle --platform=node --format=esm --outfile="$LAB/agent-transport.test.mjs"
node --test "$LAB/agent-transport.test.mjs"
timeout 35s node tools/verify-terminal-bottom.mjs "$base/" ai
