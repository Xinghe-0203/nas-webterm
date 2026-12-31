#!/usr/bin/env python3
"""Real packaged cmd/support_limits entry point and strict redaction/in-place restore."""
import json, os, subprocess, tempfile
from pathlib import Path
root=Path(__file__).resolve().parents[1]
with tempfile.TemporaryDirectory() as tmp:
    base=Path(tmp)/"nas-webterm"; var=base/"var";var.mkdir(parents=True)
    env=dict(os.environ,TRIM_PKGVAR=str(var),TRIM_PKGHOME=str(base/"home"),TRIM_APPDEST=str(base/"target"))
    target=var/"settings.env"
    private=b"STARTUP_COMMAND=DO_NOT_EXPORT\nSHELL_ACCOUNT=root\nSTRICT_ADMIN=true\n"
    target.write_bytes(private+b"IDLE_MINUTES=1\nMAX_SESSIONS=2\nMAX_SESSIONS=03")
    def invoke(action,data=b"",ok=True):
        r=subprocess.run([str(root/"cmd/support_limits"),action],env=env,input=data,capture_output=True)
        assert (r.returncode==0)==ok,(action,r.returncode,r.stderr)
        assert b"DO_NOT_EXPORT" not in r.stdout+r.stderr
        return r.stdout
    backup=json.loads(invoke("export"));assert backup["limits"]=={"idleMinutes":1,"maxSessions":3}
    old=target.read_bytes();ino=target.stat().st_ino
    invoke("apply",json.dumps(backup).encode());assert target.read_bytes()==old and target.stat().st_ino==ino
    for data in [b" "*4100, b'[]', json.dumps({**backup,"cmd":"x"}).encode(), json.dumps({**backup,"limits":{"idleMinutes":0,"maxSessions":False}}).encode(),json.dumps({**backup,"limits":{"idleMinutes":999999,"maxSessions":4}}).encode(),b'{"schema":1,"schema":1}']:
        invoke("apply",data,False);assert target.read_bytes()==old and target.stat().st_ino==ino
    backup["limits"]["maxSessions"]=7; value=json.dumps(backup).encode()
    assert json.loads(invoke("preview",value))["proposed"]["maxSessions"]==7 and target.stat().st_ino==ino
    invoke("apply",value);assert target.read_bytes()==private+b"IDLE_MINUTES=1\nMAX_SESSIONS=7\nMAX_SESSIONS=7\n"
    assert target.stat().st_mode&0o777==0o600
    target.unlink();target.symlink_to(var/"unrelated");invoke("apply",value,False)
    assert not (var/"unrelated").exists()
print("PASS: actual quota export, no-op, preview-only, restore, duplicate migration, limits, permissions and link rejection.")
