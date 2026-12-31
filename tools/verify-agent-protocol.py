#!/usr/bin/env python3
"""Loopback-only provider -> Agent SSE -> explicit approval -> real bash PTY -> model.

Usage: python3 tools/verify-agent-protocol.py rust/target/debug/nas-webterm
Requires Linux, Python 3.9+, bash, curl, and an AI-enabled Rust binary. No API
keys, cloud endpoint, existing terminal, or external/production NAS required.
"""
import argparse
import contextlib
import http.client
import http.server
import json
import os
from pathlib import Path
import signal
import socket
import subprocess
import tempfile
import threading
import time

import agent_anthropic_fixture as claude
import agent_memory_fixture as memory
import agent_policy_fixture as policy


CASES = ("legacy-xml", "native-run", "native-json", "dsml-ascii", "dsml-wide",
         "resume-once", "native-skip", "native-stop", "native-nonzero",
         "bad-close", "truncated", "multiple", "provider-error", "text-only",
         "native-parallel", "native-cut", "native-bad-args", "native-loop", "native-python", "native-interrupt", "openai-probe") + claude.CASES + memory.CASES + policy.CASES
INVALID = {"bad-close", "truncated", "multiple", "provider-error",
           "native-parallel", "native-cut", "native-bad-args"} | claude.INVALID
NO_EXEC = INVALID | {"native-skip", "native-stop", "text-only", "anthropic-skip", "anthropic-refusal"}
REASON = "fixture-reasoning-for-this-tool-round"
RESULT = "Fixture summary complete."
CALL_ID = "call_local_42"
BASE = "/app/nas-webterm/api"


def check(value, message):
    if not value:
        raise ValueError(message)


def shell(case):
    # All effects are confined to the temporary working directory. The computed
    # output is deliberately absent from both user text and the command string.
    if case == "policy-confirm":
        # Inert text intentionally classifies as a disk-tool warning, no disk tool runs.
        return "printf '%s' 'mkfs' > /dev/null; printf x >> policy-confirm.count; printf 'probe=42'"
    if case == "native-interrupt":
        return "python3 native-interrupt.py; printf x >> native-interrupt.late"
    if case == "native-python":
        return """printf 'x' >> native-python.count; python3 -c 'print("probe=" + str(6 * 7))'"""
    return ("printf 'x' >> " + case + ".count; printf 'probe=%d\\n' \"$((6*7))\""
            + ("; false" if case == "native-nonzero" else ""))


def interrupt_fixture(home):
    # Readiness comes from the actual foreground process, not an earlier Bash
    # builtin. No race with a short sleep naturally finishing under CI load.
    (home / "native-interrupt.py").write_text("""
import os
from pathlib import Path
import signal
import time

def interrupted(signum, frame):
    Path("native-interrupt.signal").write_text("SIGINT")
    # Preserve a real signal exit status so interactive Bash discards the
    # remaining semicolon-separated command, just as with a manual Ctrl+C.
    signal.signal(signal.SIGINT, signal.SIG_DFL)
    os.kill(os.getpid(), signal.SIGINT)

signal.signal(signal.SIGINT, interrupted)
assert os.tcgetpgrp(0) == os.getpgrp()
with Path("native-interrupt.count").open("a") as f:
    f.write("x")
Path("native-interrupt.ready").touch()
# A lost cancellation must fail the test, not hang the suite indefinitely.
deadline = time.monotonic() + 30
while time.monotonic() < deadline:
    time.sleep(.05)
Path("native-interrupt.child-late").touch()
""")
    # The backend appends this fixture hook after its normal prompt marker.
    # A fresh Bash prompt proves the cancelled child exited and that the whole
    # command line finished, including the decision not to execute its tail.
    (home / ".bashrc").write_text(
        "PROMPT_COMMAND='if [ -e native-interrupt.ready ]; then "
        "printf x > native-interrupt.prompt; fi'\n"
    )


def wait_for_file(path, timeout=5):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if path.exists():
            return True
        time.sleep(.01)
    return path.exists()


def dsml(case):
    bar = "|" if case == "dsml-ascii" else "｜"
    p = bar + "DSML" + bar
    body = (f'<{p}invoke name="execute_command"><{p}parameter name="command" string="true">'
            f'{shell(case)}</{p}parameter><{p}parameter name="purpose" string="true">'
            f'测试</{p}parameter></{p}invoke>')
    if case == "bad-close":
        body = body.replace(f'测试</{p}parameter>', "测试</purpose>")
    if case == "multiple":
        body += body
    return f'开始检查。\n\n<{p}calls>{body}</{p}calls>'


class Provider(http.server.BaseHTTPRequestHandler):
    """Only generates scripted harmless assistant turns; never runs commands."""

    def log_message(self, *unused):
        pass

    def do_POST(self):
        case = self.server.case
        is_claude = case in claude.CASES
        if self.path != ("/v1/messages" if is_claude else "/v1/chat/completions"):
            self.send_error(404)
            return
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        if is_claude:
            auth_ok = (self.headers.get("anthropic-version") == "2023-06-01"
                       and self.headers.get("x-api-key") == "fixture-claude"
                       and self.headers.get("authorization") is None)
        else:
            auth_ok = (self.headers.get("authorization") == "Bearer fixture-openai"
                       and self.headers.get("x-api-key") is None)
        self.server.auth_ok.append(auth_ok)
        self.server.bodies.append(body)
        turn = len(self.server.bodies)
        if case in memory.CASES:
            memory.respond(self)
            return
        if is_claude:
            claude.respond(self, case, body, turn, shell(case), RESULT)
            return
        text, call = RESULT, None
        if (turn == 1 and case != "openai-probe") or (case == "native-loop" and turn == 2) or case == "policy-failure-loop":
            if case == "provider-error":
                self.send_error(503, "fixture unavailable")
                return
            if case == "text-only":
                text = "这是显示示例，不是终端指令：\n\n~~~sh\n" + shell(case) + "\n~~~"
            elif case == "legacy-xml":
                text = (f"<execute_command><command>{shell(case)}</command>"
                        "<purpose>测试</purpose></execute_command>")
            elif case.startswith("dsml") or case in {"bad-close", "truncated", "multiple"}:
                text = dsml(case)
                if case == "truncated":
                    text = text[:text.rfind("</")]
            else:
                text = ""
                cmd = f"printf {turn} >> policy-failure-loop.count; false" if case == "policy-failure-loop" else shell(case)
                args = {"command": cmd, "purpose": "本地回归"}
                call = {"id": CALL_ID if turn == 1 else "call_again", "type": "function", "function": {
                    "name": "execute_command", "arguments": json.dumps(args, ensure_ascii=False)}}
                if case == "native-bad-args":
                    call["function"]["arguments"] = '{"command":'
        self.send_response(200)
        stream = bool(body.get("stream"))
        self.send_header("Content-Type", "text/event-stream" if stream else "application/json")
        self.end_headers()
        finish = "tool_calls" if call else "stop"
        if not stream:
            message = {"role": "assistant", "content": text or None}
            if call:
                message.update(tool_calls=[call], reasoning_content=REASON)
            self.wfile.write(json.dumps({"choices": [{"index": 0, "message": message,
                                                      "finish_reason": finish}]}).encode())
            return

        def delta(d, end=None):
            frame = {"choices": [{"index": 0, "delta": d, "finish_reason": end}]}
            self.wfile.write(("data: " + json.dumps(frame, ensure_ascii=False) + "\n\n").encode())

        if call:
            delta({"role": "assistant", "reasoning_content": REASON})
            fun = call["function"]
            delta({"tool_calls": [{"index": 0, "id": call["id"], "type": "function",
                                   "function": {"name": fun["name"], "arguments": ""}}]})
            for i in range(0, len(fun["arguments"]), 5):
                delta({"tool_calls": [{"index": 0, "function": {
                    "arguments": fun["arguments"][i:i + 5]}}]})
            if case == "native-parallel":
                delta({"tool_calls": [{"index": 1, **{**call, "id": "call_second"}}]})
        else:
            # Break DSML tag names, not just lines, to catch early SSE leaks.
            for i in range(0, len(text), 2):
                delta({"content": text[i:i + 2]})
        if case not in {"truncated", "native-cut"} or turn != 1:
            delta({}, finish)
            self.wfile.write(b"data: [DONE]\n\n")


def request(port, path, data=None, method=None):
    c = http.client.HTTPConnection("127.0.0.1", port, timeout=6)
    c.request(method or ("GET" if data is None else "POST"), BASE + path,
              body=None if data is None else json.dumps(data).encode(),
              headers={} if data is None else {"Content-Type": "application/json"})
    return c, c.getresponse()


def api(port, path, data=None, method=None):
    c, response = request(port, path, data, method)
    try:
        payload = response.read()
        check(response.status == 200, f"{path}: HTTP {response.status} {payload[:180]!r}")
        return json.loads(payload)
    finally:
        c.close()


def events(response):
    seq = None
    payload = None
    for raw in iter(response.readline, b""):
        line = raw.decode().rstrip("\r\n")
        if line.startswith("id:"):
            seq = int(line[3:])
        elif line.startswith("data:"):
            payload = json.loads(line[5:])
        elif not line and payload is not None:
            yield seq, payload
            seq = payload = None


def run_case(port, provider, case, home):
    provider.case, provider.bodies, provider.auth_ok = case, [], []
    is_claude = case in claude.CASES or case=="policy-anthropic"
    api(port, "/ai/config", {"stream": case not in {"native-json", "anthropic-json"},
                             "protocol": "anthropic" if is_claude else "openai",
                             "baseUrl": f"http://127.0.0.1:{provider.server_port}/v1",
                             "model": "claude-test" if is_claude else "deepseek-flash",
                             "apiKey": "fixture-claude" if is_claude else "fixture-openai"})
    if case in policy.CASES:
        return policy.run(port,provider,case,home,api,request,events,check,shell)
    if case in memory.CASES:
        return memory.run(port, provider, case, api, request, events, check)
    if case.endswith("-probe"):
        origin = f"http://127.0.0.1:{provider.server_port}"
        # Settings accepts the usual base URL and also a complete Messages URL.
        # The unsaved connectivity test must not install tools or change the saved settings.
        paths = ("", "/v1/messages") if is_claude else ("/v1", "/v1/chat/completions")
        saved = api(port, "/ai/config")["data"]
        failed = case in {"anthropic-truncated-probe", "anthropic-auth-probe",
                          "anthropic-tool-probe", "anthropic-unframed-probe"}
        limited = case in {"anthropic-limited-probe", "anthropic-empty-probe"}
        for path in paths:
            conn, response = request(port, "/ai/test", {"baseUrl": origin + path,
                        "protocol": "anthropic" if is_claude else "openai",
                        "apiKey": "fixture-claude" if is_claude else "fixture-openai"})
            try:
                reply = json.loads(response.read())
                if failed:
                    check(response.status == 502 and not reply["ok"], "incomplete/error probe falsely succeeded")
                    check("fixture-claude" not in reply["error"], "probe error exposed API key")
                else:
                    check(response.status == 200 and reply["ok"], "connectivity probe failed")
                    check(reply["data"].get("limited") == limited, "incorrect probe completeness")
                    if limited:
                        check(not reply["data"]["reply"].strip() and reply["data"]["warning"],
                              "response without visible text should warn rather than claim tool support")
            finally:
                conn.close()
        check(len(provider.bodies) == len(paths) and all(provider.auth_ok), "incorrect probe transport")
        check(all(not b.get("tools") and b.get("max_tokens") == (256 if is_claude else 8) for b in provider.bodies),
              "connectivity test unexpectedly enabled tools or changed its protocol-specific budget")
        check(api(port, "/ai/config")["data"] == saved, "unsaved test mutated saved settings")
        return
    if case == "native-interrupt":
        interrupt_fixture(home)
    sid = api(port, "/sessions", {})["data"]["id"]
    c = None
    try:
        rid = "fixture-" + case
        c, response = request(port, "/ai/agent", {"sid": sid, "requestId": rid, "text": rid})
        check(response.status == 200, f"start HTTP {response.status}")
        run = response.getheader("X-Run-Id")
        conversation = response.getheader("X-Conversation-Id")
        check(run, "missing run id")
        ident = {"sid": sid, "runId": run, "requestId": rid}
        received, last, resumed = [], 0, False
        counter = home / (case + ".count")
        done = False
        while not done:
            for seq, frame in events(response):
                check(seq is not None and seq > last, f"non-increasing event id {seq} after {last}")
                last = seq
                received.append(frame)
                if frame["type"] == "command":
                    check(case not in INVALID and case not in {"text-only", "anthropic-refusal"}, "unexpected command proposal; not approved")
                    check(sum(f["type"] == "command" for f in received) == 1, "duplicate command proposal; not approved")
                    check(frame.get("command") == shell(case), "incorrect command in card")
                    check(frame.get("needsApproval") and not frame.get("auto"), "not awaiting approval")
                    check(not counter.exists(), "command side effect before approval")
                    if case == "resume-once" and not resumed:
                        c.close()
                        c, response = request(port, "/ai/agent/resume", {**ident, "afterSeq": last})
                        check(response.status == 200, f"resume HTTP {response.status}")
                        resumed = True
                    decision = {"native-skip": "skip", "anthropic-skip": "skip", "native-stop": "stop"}.get(case, "run")
                    extra = {}
                    if decision=="run" and frame.get("requiresSecondConfirmation"):
                        armed=api(port,"/ai/agent/decide",{**ident,"step":frame["step"],"decision":"arm"})
                        extra["confirmToken"]=armed["data"]["confirmToken"]
                    api(port, "/ai/agent/decide", {**ident, **extra, "step": frame["step"],
                                                   **({"command": frame["command"]} if decision == "run" else {}),
                                                   "decision": decision})
                    if case == "resume-once" and resumed:
                        break  # continue on the newly opened event stream
                if case == "native-interrupt" and frame["type"] == "exec":
                    check(wait_for_file(home / "native-interrupt.ready"),
                          "foreground process did not enter PTY before cancel")
                    check(counter.read_text() == "x", "incorrect dispatch count before cancel")
                    cancelled = api(port, "/ai/agent/decide", {**ident, "decision": "stop"})
                    check(cancelled["data"]["cancelled"], "cancel request was not acknowledged")
                if frame["type"] == "done":
                    done = True
                    break
            else:
                raise ValueError("event stream ended without done")
        kinds = [f["type"] for f in received]
        md = "".join(f.get("text", "") for f in received if f["type"] == "md")
        check(not any(marker in md for marker in ("DSML", "<|", "<｜", "</|", "</｜", "<execute_command")), f"tool syntax leaked: {md[:120]!r}")
        check(kinds.count("done") == 1, "expected exactly one done")
        errors = [f["error"] for f in received if f["type"] == "error"]
        if case == "anthropic-refusal":
            check(errors or md.strip(), "provider refusal was silently ignored")
        elif case == "anthropic-reused-id":
            check(errors, "duplicate tool id should stop before another approval")
        elif case in INVALID:
            check(errors, f"invalid/error upstream accepted as prose: {kinds}")
            check(kinds.count("command") == 0, "invalid response showed approval")
        else:
            check(not errors, f"unexpected agent error: {errors}")
        if case in NO_EXEC:
            check("exec" not in kinds and "observed" not in kinds and not counter.exists(),
                  f"unapproved effect: {kinds}")
            if case in {"native-stop", "native-skip", "anthropic-skip"}:
                check(kinds.count("command") == 1, f"missing pending card: {kinds}")
            if case == "text-only":
                check(shell(case) in md, "display-only shell example disappeared")
        elif case == "native-interrupt":
            check(kinds.count("exec") == 1 and "observed" not in kinds, "cancelled command reported a finished result")
            check(wait_for_file(home / "native-interrupt.signal"),
                  "foreground process never received SIGINT")
            check(wait_for_file(home / "native-interrupt.prompt"),
                  "foreground process did not return control to Bash")
            check((home / "native-interrupt.signal").read_text() == "SIGINT",
                  "stop did not deliver the expected signal")
            check(counter.read_text() == "x"
                  and not (home / "native-interrupt.child-late").exists()
                  and not (home / "native-interrupt.late").exists(),
                  "interrupted process or remaining shell command continued after stop")
        else:
            check(kinds.count("command") == kinds.count("exec") == kinds.count("observed") == 1,
                  f"not exactly one execution/observation: {kinds}")
            output = next(f for f in received if f["type"] == "observed")
            check("probe=42" in output["output"] and not output["timedOut"], f"PTY output: {output}")
            check(output["exitCode"] == int(case == "native-nonzero"), f"wrong exit code: {output}")
            check(counter.read_text() == "x", "expected exactly one PTY side effect")
            if case == "anthropic-reused-id":
                check(not (home / "reused-id-second.count").exists(), "second tool id reused to run a command")
            elif case == "native-loop":
                check("循环" in md, "model repeated a command but loop was not reported")
            else:
                check(md.endswith(RESULT), f"missing final summary: {md!r}")
            turn = api(port, "/ai/history/" + conversation)["data"]["turns"][-1]
            blocks = turn["blocks"]
            recorded = [b["command"] for b in blocks if b["type"] == "command"]
            check(len(recorded) == 1 and "probe=42" in recorded[0]["output"],
                  "history missing or duplicating real PTY output")
            prose = "".join(b.get("text", "") for b in blocks if b["type"] == "text")
            check(not any(marker in prose for marker in ("DSML", "<|", "<｜", "</|", "</｜", "<execute_command")),
                  "tool syntax visible after history reload")
        turns = provider.bodies
        expected = 2 if case not in (INVALID | {"native-stop", "native-interrupt", "text-only", "anthropic-refusal"}) else 1
        check(len(turns) == expected, f"model called {len(turns)} times, expected {expected}")
        check(provider.auth_ok and all(provider.auth_ok), "incorrect provider authentication headers")
        if is_claude:
            claude.verify(check, turns, case, expected)
        if case.startswith("native") or case == "resume-once":
            check(any(t.get("function", {}).get("name") == "execute_command"
                      for t in turns[0].get("tools", [])), "no native execute_command schema in request")
            if expected == 2:
                a, r = turns[1]["messages"][-2:]
                check(a.get("role") == "assistant" and a["tool_calls"][0]["id"] == CALL_ID,
                      "assistant tool call missing on second round")
                check(a.get("reasoning_content") == REASON, "DeepSeek reasoning not replayed")
                check(r.get("role") == "tool" and r.get("tool_call_id") == CALL_ID,
                      "tool result not bound to call id")
        if not is_claude and expected == 2 and case not in NO_EXEC:
            check("probe=42" in turns[1]["messages"][-1]["content"], "model never received PTY output")
    finally:
        if c:
            c.close()
        api(port, "/sessions/" + sid, method="DELETE")
        if case == "native-interrupt":
            (home / ".bashrc").unlink()


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("binary", type=Path)
    p.add_argument("--case", dest="cases", action="append", choices=CASES)
    args = p.parse_args()
    binary = args.binary.resolve(strict=True)
    failures = []
    with tempfile.TemporaryDirectory(prefix="nas-agent-qa-") as d, \
            http.server.ThreadingHTTPServer(("127.0.0.1", 0), Provider) as provider:
        root = Path(d)
        home, ui = root / "home", root / "ui"
        home.mkdir()
        ui.mkdir()
        (ui / "index.html").write_text("fixture")
        cfg = root / "ai.json"
        cfg.write_text(json.dumps({"enabled": True, "apiKey": "fixture-openai",
                                   "baseUrl": f"http://127.0.0.1:{provider.server_port}/v1",
                                   "model": "deepseek-flash", "reasoningEffort": "high",
                                   "includeContext": False, "memoryEnabled": False}))
        worker = threading.Thread(target=provider.serve_forever, daemon=True)
        worker.start()
        with socket.socket() as sock:
            sock.bind(("127.0.0.1", 0))
            port = sock.getsockname()[1]
        name = "qa-agent-" + str(os.getpid())
        with (root / "app.log").open("wb") as log:
            proc = subprocess.Popen([str(binary), "--host", "127.0.0.1", "--port", str(port),
                                     "--ui-dir", str(ui), "--gateway-prefix", "/app/nas-webterm",
                                     "--app-name", name, "--shell", "/bin/bash", "--cwd", str(home),
                                     "--ai-config", str(cfg), "--require-admin", "false"],
                                    cwd=root, start_new_session=True, stdout=log, stderr=log,
                                    env={"HOME": str(home), "PATH": "/usr/local/bin:/usr/bin:/bin",
                                         "TMPDIR": d, "LANG": "C.UTF-8"})
            try:
                for _ in range(100):
                    if proc.poll() is not None:
                        raise RuntimeError((root / "app.log").read_text()[-500:])
                    try:
                        if api(port, "/healthz").get("data", {}).get("app") == name:
                            break
                    except OSError:
                        pass
                    time.sleep(.05)
                else:
                    raise RuntimeError("fixture backend did not start")
                for case in args.cases or CASES:
                    try:
                        run_case(port, provider, case, home)
                        print("PASS", case, flush=True)
                    except Exception as e:
                        failures.append(case)
                        print("FAIL", case, str(e), flush=True)
            finally:
                with contextlib.suppress(ProcessLookupError):
                    os.killpg(proc.pid, signal.SIGTERM)
                try:
                    proc.wait(timeout=3)
                except subprocess.TimeoutExpired:
                    os.killpg(proc.pid, signal.SIGKILL)
                    proc.wait()
                provider.shutdown()
    return int(bool(failures))


if __name__ == "__main__":
    raise SystemExit(main())
