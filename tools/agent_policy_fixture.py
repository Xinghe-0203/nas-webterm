"""User-visible safety modes against a real Agent, a harmless provider, and Bash.
Only loopback and files in the test's temporary home. No privileged commands."""
import json
from pathlib import Path


CASES = ("policy-native", "policy-anthropic", "policy-xml", "policy-dsml",
         "policy-text", "policy-pending-revocation", "policy-audit-failure", "policy-confirm", "policy-failure-loop", "policy-goal-budget")


def run(port, provider, case, home, api, request, events, check, command):
    wire = {"policy-native":"native-run", "policy-anthropic":"anthropic-stream",
            "policy-xml":"legacy-xml", "policy-dsml":"dsml-ascii", "policy-text":"text-only",
            "policy-confirm":"policy-confirm"}.get(case, "native-run")
    readonly = case not in {"policy-pending-revocation","policy-audit-failure","policy-confirm","policy-failure-loop","policy-goal-budget"}
    if case=="policy-goal-budget":
        api(port,"/ai/config",{"contextWindow":8000})
    if case=="policy-failure-loop": wire=case
    state = api(port,"/ai/config",{"readOnly":readonly,"memoryEnabled":False})
    check(state["data"]["readOnly"] is readonly,"settings status mismatched")
    provider.case = wire
    root = home.parent
    bad = case == "policy-audit-failure"
    log = root / "ai-audit.jsonl"
    backup = root / "saved-policy-log"
    if bad:
        if log.exists(): log.rename(backup)
        log.mkdir()
    token = None
    sid = api(port, "/sessions", {})["data"]["id"]
    c = None
    question = "private_user_fixture_do_not_log" if case!="policy-goal-budget" else "保留完整任务和限制"*12000
    try:
        counter = home/(wire+".count")
        counter.unlink(missing_ok=True)
        c,response = request(port, "/ai/agent", {"sid":sid,"requestId":case,"text":question})
        check(response.status==200,"agent didn't start")
        run_id=response.getheader("X-Run-Id")
        seen=[]
        def decision(body,status,code=None):
            conn,result=request(port,"/ai/agent/decide",{"sid":sid,"runId":run_id,"requestId":case,"step":0,**body})
            try:
                data=json.loads(result.read())
                check(result.status==status and (code is None or data.get("code")==code),
                      f"decision {body['decision']} {result.status}/{data.get('code')} expected {status}/{code}")
                return data
            finally:
                conn.close()
        for _,frame in events(response):
            seen.append(frame)
            if frame["type"]=="command":
                check(not readonly and not bad,"unexpected approval card")
                if case=="policy-failure-loop":
                    step=frame["step"]
                    check(step<3 and (counter.read_text() if counter.exists() else "")=="123"[:step],"unexpected command before approval")
                    params={"decision":"run","step":step}
                    if frame["requiresSecondConfirmation"]:
                        params["confirmToken"]=decision({"decision":"arm","step":step},200)["data"]["confirmToken"]
                    decision(params,200)
                    continue
                check(not counter.exists(),"unexpected effect before approval")
                if case=="policy-confirm":
                    check(frame["requiresSecondConfirmation"],"harmless warning fixture should require extra confirmation")
                    decision({"decision":"run"},409,"confirm_required")
                    last=decision({"decision":"arm"},200)["data"]["confirmToken"]
                    token=decision({"decision":"arm"},200)["data"]["confirmToken"]
                    check(token!=last,"new arming did not replace token")
                    decision({"decision":"run","confirmToken":last},409,"confirm_required")
                    decision({"decision":"run","command":"printf harmless-edit","confirmToken":token},409,"confirm_required")
                    check(not counter.exists(),"rejected confirmation had a side effect")
                    decision({"decision":"run","confirmToken":token},200)
                else:
                    api(port,"/ai/config",{"readOnly":True})
                    decision({"decision":"run"},409,"read_only")
                    api(port,"/ai/config",{"readOnly":False})
            if frame["type"]=="done": break
        kinds=[e["type"] for e in seen]
        check(kinds.count("done")==1,"missing completion")
        if case=="policy-failure-loop":
            check(len(provider.bodies)==kinds.count("observed")==3 and counter.read_text()=="123" and "error" in kinds,
                  "consecutive unsuccessful steps did not terminate")
        elif case=="policy-goal-budget":
            check(not provider.bodies and "error" in kinds and "command" not in kinds,"partial user goal was sent upstream")
        elif case=="policy-confirm":
            check(kinds.count("exec")==kinds.count("observed")==1 and counter.read_text()=="x","wrong execution count")
            decision({"decision":"run","confirmToken":token},409,"no_pending")
            audit=api(port,"/ai/audit")["data"]
            rows=[r for r in audit["events"] if r["runId"]==run_id]
            actions=[r["action"] for r in reversed(rows)]
            check(audit["persistent"] and actions==["started","proposed","armed","armed","approved","dispatch_intent","dispatched","observed","finished"],f"wrong audit actions: {actions}")
            check(question not in log.read_text() and command(wire) not in log.read_text() and token not in log.read_text(),"audit leaked sensitive detail")
            check(log.stat().st_mode&0o777==0o600,"audit file permissions")
        elif case=="policy-text":
            check("md" in kinds and not any(k in kinds for k in ("command","exec","error")),"advice-only text failed")
        else:
            check("error" in kinds and "exec" not in kinds and not counter.exists(),"blocked action reached terminal")
        if readonly:
            check(len(provider.bodies)==1 and "tools" not in provider.bodies[0],"advisory request registered tools")
        elif case=="policy-pending-revocation":
            check(kinds.count("command")==1 and len(provider.bodies)==1,"revoked approval re-ran")
    finally:
        if c: c.close()
        if bad:
            log.rmdir()
            if backup.exists(): backup.rename(log)
        api(port,"/ai/config",{"readOnly":False,"contextWindow":1000000})
        api(port,"/sessions/"+sid,method="DELETE")
