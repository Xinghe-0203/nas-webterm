#!/usr/bin/env python3
"""Privileged acceptance on an ISOLATED native Linux CI runner only.
Usage: sudo python3 tools/verify-terminal-account.py <binary> "$(id -un)" --edition ai|plain
Does not create or alter host users/groups. Copies all package state to /tmp;
exercises installation/config callbacks, protected Unix gateway and real PTYs.
"""
import argparse
import http.client
import json
import os
from pathlib import Path
import pwd
import shlex
import shutil
import socket
import stat
import subprocess
import tempfile
import time


def check(cond, detail):
    if not cond:
        raise AssertionError(detail)


class UnixHTTP(http.client.HTTPConnection):
    def __init__(self, path):
        super().__init__("localhost", timeout=6)
        self.path = path

    def connect(self):
        self.sock = socket.socket(socket.AF_UNIX)
        self.sock.settimeout(6)
        self.sock.connect(str(self.path))


def api(path, method, endpoint, body=None, admin=True):
    conn = UnixHTTP(path)
    headers = {"Host": "localhost", "Origin": "http://localhost", "X-Nas-Webterm-Client": "1", "Content-Type": "application/json"}
    if admin:
        headers["X-Trim-Isadmin"] = "true"
        headers["X-Trim-Username"] = "fixture"
    try:
        conn.request(method, "/app/nas-webterm/api/"+endpoint,
                     None if body is None else json.dumps(body), headers)
        res = conn.getresponse()
        return res.status, json.loads(res.read())
    finally:
        conn.close()


def run(binary, user, ai, tmux=False):
    check(os.geteuid() == 0, "requires isolated CI root")
    pw = pwd.getpwnam(user)
    check(1000 <= pw.pw_uid < 65534 and pw.pw_gid != 0, "requires existing standard UID")
    project = Path(__file__).resolve().parents[1]
    with tempfile.TemporaryDirectory(prefix="nwt-ids.", dir="/tmp") as d:
        root = Path(d); root.chmod(0o711)
        app = root/"nas-webterm"; app.mkdir(0o755)
        var = app/"var"; home = app/"home"; target = app/"target"; ui = target/"ui"
        for p in [var, home, target, ui, target/"server"]:
            p.mkdir(0o700)
        (ui/"index.html").write_text("fixture")
        exe = target/"server/nas-webterm"
        shutil.copyfile(binary, exe); exe.chmod(0o755)
        cmd = app/"cmd"; shutil.copytree(project/"cmd", cmd)
        for f in cmd.iterdir():
            f.chmod(0o755)
        private_tmp = root/"service-only-tmp"; private_tmp.mkdir(0o700)
        fixture = root/"fixture"; fixture.mkdir(0o755); fixture.chmod(0o755)
        # Root-only file owned by this test, never inspect or change actual NAS secrets.
        secret = root/"private"; secret.write_text("private fixture"); secret.chmod(0o600)
        cwd = root/"ordinary"; cwd.mkdir(0o700); os.chown(cwd, pw.pw_uid, pw.pw_gid)
        inspector = fixture/"probe.py"
        inspector.write_text("""import json, os, sys
from pathlib import Path
status = Path('/proc/self/status').read_text().splitlines()
keys = ('Uid','Gid','Groups','NoNewPrivs')
rows = {k:[int(x) for x in next(r for r in status if r.startswith(k+':')).split()[1:]] for k in keys}
try:
    with open(sys.argv[2], 'rb') as f: f.read(1)
    can_read = True
except PermissionError:
    can_read = False
caps = {k:int(next(r for r in status if r.startswith(k+':')).split()[1],16)
        for k in ('CapEff','CapInh','CapPrm','CapAmb')}
doc = dict(rows, caps=caps, cwd=os.getcwd(), home=os.environ['HOME'], user=os.environ['USER'], shell=os.environ['SHELL'],
           marker=sys.argv[3], leaked='NWT_TEST_PRIVATE' in os.environ, tmp_leaked='TMPDIR' in os.environ,
           can_read=can_read, tty_uid=os.fstat(0).st_uid)
dest=Path(sys.argv[1]); tmp=dest.with_suffix('.tmp'); tmp.write_text(json.dumps(doc)); tmp.replace(dest)
""")
        inspector.chmod(0o644)
        args = dict(os.environ, TRIM_APPDEST=str(target), TRIM_PKGVAR=str(var), TRIM_PKGHOME=str(home),
                    TMPDIR=str(private_tmp), NWT_TEST_PRIVATE="must-not-reach-shell",
                    wizard_default_shell="/bin/bash", wizard_default_cwd=str(cwd),
                    wizard_startup_command="", wizard_strict_admin="true")
        args.pop("NAS_WEBTERM_NO_SUPERVISE", None)
        sock = target/"app.sock"
        def call(script, *argv, yes=True, **patch):
            r = subprocess.run([str(cmd/script), *argv], env={**args, **patch},
                               capture_output=True, text=True, timeout=75)
            check((r.returncode==0)==yes, f"{script} {argv}: status {r.returncode} {r.stderr}")
        def shell_info(expected, dest, expect_ai_marker, which_shell):
            code = ('if command -v __naswt_mark >/dev/null 2>&1; then m=loaded; else m=absent; fi; '
                    f'python3 {shlex.quote(str(inspector))} {shlex.quote(str(dest))} {shlex.quote(str(secret))} "$m"')
            status, session = api(sock,"POST","sessions",{"cmd":code})
            check(status==200, session); sid=session["data"]["id"]
            rc = None
            try:
                for _ in range(100):
                    if dest.is_file():
                        break
                    time.sleep(.07)
                check(dest.is_file(), "actual PTY did not produce identity evidence")
                data=json.loads(dest.read_text()); uid=expected.pw_uid
                check(data["Uid"]==[uid]*4 and data["Gid"]==[expected.pw_gid]*4, data)
                check(data["home"]==expected.pw_dir and data["user"]==expected.pw_name, data)
                check(not data["leaked"] and not data["tmp_leaked"] and data["tty_uid"]==uid, data)
                check(data["can_read"]==(uid==0) and data["shell"]==which_shell, data)
                check((data["marker"]=="loaded")==expect_ai_marker, data)
                if expect_ai_marker:
                    # Inspect the precise running Bash --rcfile rather than
                    # enumerating other users' temporary files.
                    argv = Path(f"/proc/{session['data']['pid']}/cmdline").read_bytes().split(b"\0")
                    rc = Path(os.fsdecode(argv[argv.index(b"--rcfile")+1]))
                    check(rc.parent.parent==Path("/tmp") and rc.parent.name.startswith(".naswt-rcbox-")
                          and rc.name==f".naswt-rc-{sid}" and sid not in rc.parent.name, rc)
                    f, d = rc.lstat(), rc.parent.lstat()
                    check(stat.S_ISREG(f.st_mode) and f.st_nlink==1 and f.st_uid==uid
                          and stat.S_IMODE(f.st_mode)==0o600 and stat.S_ISDIR(d.st_mode)
                          and d.st_uid==0 and stat.S_IMODE(d.st_mode)==(0o700 if uid==0 else 0o711)
                          and f"nas-webterm-prompt:{sid};" in rc.read_text(), "rcfile ownership/mode/session")
                if uid != 0:
                    check(data["NoNewPrivs"] == [1] and not any(data["caps"].values()) and data["cwd"]==str(cwd), data)
                    check(set(data["Groups"])==set(os.getgrouplist(expected.pw_name,expected.pw_gid)), data)
                return sid
            finally:
                api(sock,"DELETE","sessions/"+sid)
                if rc is not None:
                    check(not rc.exists() and not rc.parent.exists(), "own Bash rcfile was not cleaned")
        # No unmanaged/development root server, including on loopback.
        bare=subprocess.run([str(exe), "--port", "18989"], env=args, capture_output=True, timeout=5)
        check(bare.returncode != 0, "unmanaged root service accepted")
        ordinary=dict(wizard_account_mode="ordinary", wizard_account_name=user)
        try:
            call("install_init")  # preflight precedes package application; submission is checked in callback
            call("install_callback",yes=False)
            call("install_callback",yes=False,wizard_account_mode="root",wizard_root_ack="")
            call("install_callback",yes=False,wizard_account_mode="ordinary",wizard_account_name="root")
            check(not (var/"settings.env").exists(), "invalid installs created settings")
            call("install_callback",wizard_account_mode="ordinary",wizard_account_value=user)
            call("main","start"); check(stat.S_IMODE(sock.stat().st_mode)==0o600,"socket not private")
            check(api(sock,"GET","config",admin=False)[0]==403,"gateway auth not required")
            meta=api(sock,"GET","config")[1]["data"]
            check((meta["terminalAccount"],meta["terminalUid"])==(user,pw.pw_uid),meta)
            shell_info(pw,cwd/"facts.json",ai,"/bin/bash")
            if tmux:
                from workspace_account_fixture import run as verify_workspace
                verify_workspace(pw, target, sock, api, ai)
            cfg=var/"settings.env"; old=cfg.read_bytes()
            call("config_callback",yes=False,wizard_account_mode="root",wizard_root_ack="no")
            check(cfg.read_bytes()==old,"invalid change mutated settings")
            call("config_callback",yes=False,wizard_account_mode="root",wizard_root_ack="ROOT",
                 wizard_startup_command="echo harmless",wizard_default_shell="/bin/sh")
            check(cfg.read_bytes()==old,"startup command carried into root")
            call("config_callback",wizard_account_mode="root",wizard_root_ack="ROOT",
                 wizard_default_shell="/bin/sh",wizard_default_cwd=str(root))
            check(api(sock,"GET","config")[1]["data"]["terminalUid"]==0, "root mode not active")
            shell_info(pwd.getpwnam("root"),root/"root-facts.json",False,"/bin/sh")
            call("main","stop")
            # Resolve the same name against a *different* pinned UID: reject, never revert to root.
            invalid = subprocess.run([exe,"--terminal-identity",user+":"+str(pw.pw_uid+10)],
                                     env=args, capture_output=True, timeout=5)
            check(invalid.returncode!=0,"stale UID accepted")
            check(not sock.exists(),"stale socket after stop")
        finally:
            call("main","stop")
        print("PASS: real packaged account wizard → private gateway → root / ordinary Bash PTY; "
              "UID/GID/groups, no_new_privs, UID pin, rcfile, privilege confirmation, clean environment, private-file access, shutdown.")

if __name__=="__main__":
    ap=argparse.ArgumentParser(description=__doc__)
    ap.add_argument("binary",type=Path); ap.add_argument("standard_user")
    ap.add_argument("--edition",choices=["ai","plain"],required=True)
    ap.add_argument("--tmux",action="store_true",help="also require real selected-account tmux attach/detach")
    cfg=ap.parse_args(); run(cfg.binary.resolve(),cfg.standard_user,cfg.edition=="ai",cfg.tmux)
