#!/usr/bin/env node
// End-to-end tests for output ordering, cached exit replay, and bounded PTY drain.
import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';

const base = new URL(process.argv[2] || 'http://127.0.0.1:18086/app/nas-webterm/');
assert.ok(['127.0.0.1', 'localhost', '[::1]'].includes(base.hostname), 'use a loopback test server');
base.pathname = base.pathname.replace(/\/+$/, '') + '/';

function terminal(command, sid, onOutput) {
  const url = new URL('api/ws', base);
  url.protocol = base.protocol === 'https:' ? 'wss:' : 'ws:';
  if (sid) url.searchParams.set('sid', sid);
  const ws = new WebSocket(url);
  ws.binaryType = 'arraybuffer';
  const data = [];
  const output = [];
  const errors = [];
  const exits = [];
  const started = performance.now();
  let ready;
  let exitMs;
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      ws.close();
      reject(new Error('terminal did not close within 5s'));
    }, 5000);
    ws.addEventListener('message', ({ data: message }) => {
      const frame = Buffer.from(message);
      const kind = frame[0];
      if (kind === 5) return; // heartbeat is not terminal data
      data.push(kind);
      const payload = frame.subarray(1);
      if (kind === 3) {
        ready = JSON.parse(payload.toString());
        if (command) ws.send(Buffer.from('\x01' + command + '\n'));
      } else if (kind === 1) {
        output.push(payload);
        onOutput?.(ws, payload);
      } else if (kind === 2) {
        exits.push(JSON.parse(payload.toString()).code);
        exitMs = performance.now() - started;
      } else if (kind === 4) {
        errors.push(payload.toString());
      }
    });
    ws.addEventListener('error', () => {
      clearTimeout(timeout);
      reject(new Error('failed to connect to the loopback WebSocket'));
    }, { once: true });
    ws.addEventListener('close', () => {
      clearTimeout(timeout);
      resolve({ data, output: Buffer.concat(output).toString(), errors, exits, ready, exitMs });
    }, { once: true });
  });
}

async function remove(sid) {
  if (sid) await fetch(new URL('api/sessions/' + encodeURIComponent(sid), base), { method: 'DELETE' });
}

function checkExit(run, code) {
  assert.deepEqual(run.errors, []);
  assert.ok(run.ready?.sid);
  assert.deepEqual(run.exits, [code], 'must report the real status exactly once');
  assert.equal(run.data[0], 3, 'ready is first');
  assert.equal(run.data.at(-1), 2, 'exit follows the last output frame');
}

for (let n = 0; n < 6; n++) {
  const run = await terminal(
    "i=0; while [ \"$i\" -lt 2000 ]; do printf '%s-%04d\\n' 'fixture-output' \"$i\"; i=$((i+1)); done; printf '%s%s\\n' FINAL -OUTPUT; exit 23",
  );
  try {
    checkExit(run, 23);
    assert.deepEqual(Array.from(run.output.matchAll(/^fixture-output-(\d{4})\r?$/gm), m => Number(m[1])),
      Array.from({ length: 2000 }, (_, i) => i), 'each output line is received once and in order');
    assert.match(run.output, /^FINAL-OUTPUT\r?$/m);
    const replay = await terminal(null, run.ready.sid);
    checkExit(replay, 23);
    assert.equal(replay.ready.sid, run.ready.sid);
    assert.equal(replay.output, run.output, 'reconnect returns the same cached final output');
  } finally {
    await remove(run.ready?.sid);
  }
}
console.log('PASS: natural exits kept all output, status, order, and reconnect replay (6 runs)');

// Disowned background jobs can hold the PTY open after the interactive bash exits.
const background = await terminal("sleep 8 & disown; printf '%s%s\\n' BACKGROUND -DONE; exit 17");
try {
  checkExit(background, 17);
  assert.match(background.output, /^BACKGROUND-DONE\r?$/m);
  assert.ok(background.exitMs < 3000, 'exit does not wait for a background job to close the PTY');
} finally {
  await remove(background.ready?.sid);
}
console.log('PASS: disowned job did not delay exit delivery');

// A TUI can change several DEC modes in one CSI, and RIS returns it to the
// primary screen. Verify actual Bash -> PTY -> WebSocket -> reconnect metadata,
// not just the byte parser. Shell echo contains printable escapes, not raw CSI.
for (const [name, sequence, expected] of [
  ['grouped DECSET', '\\033[?25;1049h', true],
  ['terminal reset', '\\033[?1049h\\033c', false],
]) {
  const run = await terminal(`printf '${sequence}'; exit 0`);
  try {
    checkExit(run, 0);
    const replay = await terminal(null, run.ready.sid);
    checkExit(replay, 0);
    assert.equal(replay.ready.altScreen, expected, name);
    assert.equal(replay.ready.needAltEnter, false, 'untrimmed mode bytes remain in replay');
    assert.equal(replay.output, run.output);
  } finally {
    await remove(run.ready?.sid);
  }
}
console.log('PASS: grouped alternate-screen controls and RIS survive actual PTY reconnect');

// A real foreground reader must still accept a large ordinary paste intact.
{
  const size = 128 * 1024;
  let sent = false;
  let tail = '';
  const run = await terminal(
    `stty -icanon -echo; printf '%s%s\\n' PASTE -READY; head -c ${size} | wc -c; exit 0`,
    null,
    (ws, bytes) => {
      if (sent) return;
      tail = (tail + bytes.toString()).slice(-256);
      if (tail.includes('PASTE-READY')) {
        sent = true;
        ws.send(Buffer.concat([Buffer.from([1]), Buffer.alloc(size, 120)]));
      }
    },
  );
  try {
    checkExit(run, 0);
    assert.ok(sent);
    assert.match(run.output, /^\s*131072\r?$/m);
  } finally {
    await remove(run.ready?.sid);
  }
}
console.log('PASS: real foreground reader received the full 128 KiB paste');
