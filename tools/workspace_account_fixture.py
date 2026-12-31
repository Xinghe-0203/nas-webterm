"""Disposable native Linux fixture called by verify-terminal-account.py --tmux.

Only the test's public executable directories temporarily gain traversal.
Never changes real packages, a user's account, or an existing tmux workspace.
"""
import os
from pathlib import Path
import shutil
import stat
import subprocess
import time
import uuid


def run(pw, target, sock, api, ai):
    uid, gid, user = pw.pw_uid, pw.pw_gid, pw.pw_name
    if os.geteuid() != 0 or uid == 0:
        raise AssertionError("root fixture + selected standard user required")
    label = "nas-webterm-assistant" if ai else "nas-webterm"
    name = "identity-" + uuid.uuid4().hex[:12]
    path = Path(f"/tmp/tmux-{uid}") / label
    if os.path.lexists(path):
        raise RuntimeError("refusing to touch an existing workspace service")
    cmd = ['"$NAS_WEBTERM_BIN"', "--attach-workspace", name]
    tmux = shutil.which("tmux", path="/usr/bin:/bin")
    if not tmux:
        raise RuntimeError("required tmux missing on isolated CI runner")
    env = dict(PATH="/usr/bin:/bin", TERM="xterm-256color", LC_ALL="C.UTF-8",
               HOME=pw.pw_dir, USER=user, LOGNAME=user, SHELL="/bin/bash", TMUX_TMPDIR="/tmp")
    def tm(*argv, start=False):
        args = ["/usr/bin/setpriv", "--no-new-privs", tmux, "-f", "/dev/null", "-L", label]
        if not start:
            args.append("-N")
        return subprocess.run(args + list(argv), env=env, cwd="/tmp", user=uid, group=gid,
            extra_groups=os.getgrouplist(user, gid), timeout=5, stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, check=True).stdout.strip()
    def show(fmt):
        return tm("display-message", "-p", "-t", f"={name}:", fmt)
    def wait(test, why):
        until = time.monotonic() + 10
        while time.monotonic() < until:
            if test():
                return
            time.sleep(.08)
        raise AssertionError(why)
    sid = inode = None
    dirs = [target, target/"server"]
    old_modes = [stat.S_IMODE(d.stat().st_mode) for d in dirs]
    try:
        tm("new-session", "-d", "-s", name, "/bin/bash", "--noprofile", "--norc", "-i", start=True)
        inode = path.lstat().st_ino
        pane = int(show("#{pane_pid}"))
        if not pane > 1 or show("#{session_attached}") != "0":
            raise AssertionError("external workspace not detached")
        # Match build.sh: ordinary users must be able to traverse the *public*
        # package path. Never open service data, configuration, UI, or homes.
        for d in dirs:
            d.chmod(0o711)
        status, data = api(sock,"POST","sessions",{"cmd":" ".join(cmd)})
        if status != 200:
            raise AssertionError(data)
        sid = data["data"]["id"]
        wait(lambda: show("#{session_attached}")=="1", "selected user's real PTY failed to attach")
        client_pid = int(tm("list-clients","-t",f"={name}","-F","#{client_pid}"))
        proc = Path(f"/proc/{client_pid}/status").read_text().splitlines()
        def get(key):
            return next(line for line in proc if line.startswith(key+":")).split()[1:]
        if get("Uid") != [str(uid)]*4 or get("NoNewPrivs") != ["1"]:
            raise AssertionError("attached client did not retain selected identity/NNP")
        if any(int(get(key)[0],16) for key in ("CapPrm","CapEff","CapInh","CapAmb")):
            raise AssertionError("attached client retained capabilities")
        if api(sock,"DELETE","sessions/"+sid)[0] != 200:
            raise AssertionError("close failed")
        sid=None
        wait(lambda: show("#{session_attached}")=="0","client not detached after close")
        if int(show("#{pane_pid}")) != pane:
            raise AssertionError("external pane unexpectedly exited")
        print(f"PASS: real root service → selected ordinary PTY → same-UID NNP tmux ({label}); "
              "no capabilities, close detached only the web client; private service directories preserved.")
    finally:
        if sid is not None:
            api(sock,"DELETE","sessions/"+sid)
        for d, mode in zip(dirs,old_modes):
            d.chmod(mode)
        if inode is not None and os.path.lexists(path) and path.lstat().st_ino==inode:
            tm("kill-session","-t",f"={name}")
