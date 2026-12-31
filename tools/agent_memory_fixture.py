"""Memory settings and real Agent SSE regression cases for verify-agent-protocol.py."""
import json
import threading

CASES = ("memory-settings", "memory-clear-midturn")


def respond(handler):
    """Hold an ordinary text-only provider turn until settings clears the memory."""
    handler.server.memory_started.set()
    if not handler.server.memory_resume.wait(5):
        handler.send_error(503, 'fixture synchronization timed out')
        return
    data = json.dumps({"choices": [{"message": {"role": "assistant",
        "content": "本地回归。<remember>旧任务的记忆</remember>"}, "finish_reason": "stop"}]}).encode()
    handler.send_response(200)
    handler.send_header("Content-Type", "application/json")
    handler.send_header("Content-Length", str(len(data)))
    handler.end_headers()
    handler.wfile.write(data)


def run(port, provider, case, api, request, events, check):
    def save(value):
        return api(port, "/ai/memory", {"text": value})

    def read():
        return api(port, "/ai/memory")["data"]["text"]

    def rejects(data):
        c, response = request(port, "/ai/memory", data)
        try:
            result = json.loads(response.read())
            check(response.status == 400 and not result["ok"], "invalid setting falsely saved")
        finally:
            c.close()

    api(port, "/ai/config", {"memoryEnabled": True, "stream": False})
    try:
        save("已保存的记忆")
        if case == "memory-settings":
            for invalid in ({}, {"text": None}, {"text": 7}, {"text": "界" * 60001}):
                rejects(invalid)
                check(read() == "已保存的记忆", "invalid request changed original memory")
            save("")
            check(not read(), "explicit clear did not work")
            return

        provider.memory_started, provider.memory_resume = threading.Event(), threading.Event()
        sid = api(port, "/sessions", {})["data"]["id"]
        c = None
        try:
            c, response = request(port, "/ai/agent", {"sid": sid, "requestId": "mem-race", "text": "检查记忆"})
            check(response.status == 200 and provider.memory_started.wait(4), "provider did not receive turn")
            save("")
            provider.memory_resume.set()
            frames = [value["type"] for _, value in events(response)]
            check("md" in frames and frames.count("done") == 1 and "error" not in frames, "incomplete real Agent response")
            check(not read(), "older provider completion resurrected manually cleared memory")
            check(len(provider.bodies) == 1, "unexpected new inference after clearing")
        finally:
            provider.memory_resume.set()
            if c: c.close()
            api(port, "/sessions/" + sid, method="DELETE")
    finally:
        api(port, "/ai/config", {"memoryEnabled": False})
