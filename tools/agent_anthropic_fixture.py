"""Scripted Claude /v1/messages wire fixtures. No network clients or credentials."""
import json


SIGNATURE = "opaque-fixture-sig/=="
THINKING = "Fixture deliberation."
TOOL_ID = "toolu_local_42"
CASES = ("anthropic-stream", "anthropic-json", "anthropic-skip", "anthropic-bad-json",
         "anthropic-cut", "anthropic-refusal", "anthropic-error", "anthropic-parallel", "anthropic-probe",
         "anthropic-reused-id", "anthropic-limited-probe", "anthropic-empty-probe",
         "anthropic-truncated-probe", "anthropic-auth-probe", "anthropic-limited-agent",
         "anthropic-tool-probe", "anthropic-unframed-probe")
INVALID = {"anthropic-bad-json", "anthropic-cut", "anthropic-error", "anthropic-parallel", "anthropic-limited-agent"}


def respond(handler, case, body, turn, command, summary):
    """Stream protocol-faithful named events, including split input + signature."""
    stream = bool(body.get("stream"))
    if case == "anthropic-auth-probe":
        handler.send_response(401)
        handler.send_header("Content-Type", "application/json")
        handler.end_headers()
        # Deliberately echo the fixture credential to validate error redaction.
        handler.wfile.write(json.dumps({"type": "error", "error": {
            "type": "authentication_error", "message": "Invalid key fixture-claude"
        }}).encode())
        return
    handler.send_response(200)
    handler.send_header("Content-Type", "text/event-stream" if stream else "application/json")
    handler.end_headers()

    def event(kind, **attrs):
        payload = json.dumps({"type": kind, **attrs}, ensure_ascii=False)
        handler.wfile.write(f"event: {kind}\ndata: {payload}\n\n".encode())

    if case == "anthropic-error" and turn == 1:
        event("error", error={"type": "overloaded_error", "message": "fixture busy"})
        return
    stop = "end_turn"
    repeat_id = case == "anthropic-reused-id" and turn == 2
    if repeat_id:
        # Distinct command, so this checks ID reuse and not the command loop guard.
        command = "printf x >> reused-id-second.count"
    if (turn > 1 and not repeat_id and not case.endswith("-probe")) or case == "anthropic-probe":
        blocks = [{"type": "text", "text": summary}]
    elif case in {"anthropic-limited-probe", "anthropic-truncated-probe",
                 "anthropic-unframed-probe", "anthropic-limited-agent"}:
        blocks = [{"type": "thinking", "thinking": THINKING, "signature": SIGNATURE}]
        stop = "max_tokens"
    elif case == "anthropic-empty-probe":
        blocks = []
    elif case == "anthropic-refusal":
        blocks = [{"type": "text", "text": "Cannot perform that fixture action."}]
        stop = "refusal"
    else:
        blocks = [{"type": "thinking", "thinking": THINKING, "signature": SIGNATURE},
                  {"type": "tool_use", "name": "execute_command", "id": TOOL_ID,
                   "input": {"command": command, "purpose": "本地回归"}}]
        if case == "anthropic-parallel":
            blocks.append({**blocks[-1], "id": "toolu_second"})
        stop = "tool_use"
    msg = {"id": "msg_local_42", "type": "message", "role": "assistant", "model": "claude-test",
           "content": blocks, "stop_reason": stop, "stop_sequence": None,
           "usage": {"input_tokens": 2, "output_tokens": 3}}
    if not stream:
        handler.wfile.write(json.dumps(msg, ensure_ascii=False).encode())
        return
    event("message_start", message={**msg, "content": [], "stop_reason": None,
                                    "usage": {"input_tokens": 2, "output_tokens": 0}})
    event("ping")
    for index, block in enumerate(blocks):
        kind = block["type"]
        if kind == "thinking":
            init = {"type": kind, "thinking": ""}
            deltas = [("thinking_delta", "thinking", THINKING),
                      ("signature_delta", "signature", SIGNATURE)]
        elif kind == "tool_use":
            init = {**block, "input": {}}
            js = json.dumps(block["input"], ensure_ascii=False)
            if case == "anthropic-bad-json":
                js = js[:-2]
            deltas = [("input_json_delta", "partial_json", js[i:i + 6]) for i in range(0, len(js), 6)]
        else:
            init = {"type": kind, "text": ""}
            deltas = [("text_delta", "text", block["text"])]
        event("content_block_start", index=index, content_block=init)
        for delta, field, value in deltas:
            event("content_block_delta", index=index, delta={"type": delta, field: value})
        event("content_block_stop", index=index)
    event("message_delta", delta={"stop_reason": stop, "stop_sequence": None},
          usage={"output_tokens": 3})
    if case == "anthropic-unframed-probe":
        # Complete JSON alone is not a complete SSE frame.
        handler.wfile.write(b'event: message_stop\ndata: {"type":"message_stop"}\n')
    elif case not in {"anthropic-cut", "anthropic-truncated-probe"}:
        event("message_stop")


def verify(check, bodies, case, turns):
    for body in bodies:
        check("system" in body and not any(m["role"] == "system" for m in body["messages"]),
              "Anthropic system instructions must be top-level")
        tool = next((t for t in body.get("tools", []) if t.get("name") == "execute_command"), {})
        check("command" in tool.get("input_schema", {}).get("properties", {}),
              "missing Anthropic tool schema")
    if turns == 2:
        a, r = bodies[1]["messages"][-2:]
        check(a["role"] == "assistant" and r["role"] == "user", "wrong Anthropic tool history roles")
        think = next(b for b in a["content"] if b["type"] == "thinking")
        check(think["thinking"] == THINKING and think["signature"] == SIGNATURE,
              "signed thinking block not preserved verbatim")
        tool = next(b for b in a["content"] if b["type"] == "tool_use")
        result = r["content"][0]
        check(tool["id"] == result.get("tool_use_id") == TOOL_ID
              and result["type"] == "tool_result", "incorrect Anthropic tool use/result pairing")
        if case != "anthropic-skip":
            check("probe=42" in json.dumps(result["content"], ensure_ascii=False),
                  "PTY output not forwarded to Anthropic")
