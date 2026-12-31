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
    pinned = None
    def tm(*argv, start=False):
        args = ["/usr/bin/setpriv", "--no-new-privs", tmux, "-f", "/dev/null"]
        if start:
            args += ["-L", label]
            fds = ()
        else:
            assert pinned is not None
            args += ["-N", "-S", f"/proc/self/fd/{pinned}"]
            fds = (pinned,)
        return subprocess.run(args + list(argv), env=env, cwd="/tmp", user=uid, group=gid,
            extra_groups=os.getgrouplist(user, gid), pass_fds=fds, timeout=5, stdin=subprocess.DEVNULL,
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
    def proc_info(pid):
        try:
            raw = Path(f"/proc/{pid}/stat").read_text()
        except FileNotFoundError:
            return None
        fields = raw[raw.rfind(")")+1:].split()
        return (pid, fields[19],fields[0])
    def running(proc):
        if proc is None:
            return False
        seen = proc_info(proc[0])
        return seen is not None and seen[:2] == proc[:2] and seen[2] not in ("Z","X")
    sid = recorded = server = pane_process = None

    def cleanup():
        if pinned is None:
            return
        try:
            if recorded is None or server is None:
                raise AssertionError("fixture server identity not verified")
            if running(server):
                if tm("list-sessions","-F","#{session_name}").splitlines() != [name] or \
                   show("#{pid}") != str(server[0]):
                    raise AssertionError("refusing to terminate an unrelated workspace")
                tm("kill-server")
            wait(lambda: not running(server) and not running(pane_process),
                 "fixture server/pane failed to exit")
            # tmux can leave a stale socket after a normal shutdown. Remove only
            # this test's original inode after proving its process is gone.
            try:
                current = path.lstat()
            except FileNotFoundError:
                current = None
            if current is not None:
                if not stat.S_ISSOCK(current.st_mode) or (current.st_dev,current.st_ino,current.st_uid) != \
                   (recorded.st_dev,recorded.st_ino,uid):
                    raise AssertionError("fixture socket replaced: refusing to unlink")
                path.unlink()
            if os.path.lexists(path):
                raise AssertionError("fixture socket not removed")
            print(f"PASS: {label} external test server/pane exited; exact socket cleaned.")
        finally:
            os.close(pinned)
    dirs = [target, target/"server"]
    old_modes = [stat.S_IMODE(d.stat().st_mode) for d in dirs]
    try:
        tm("new-session", "-d", "-s", name, "/bin/bash", "--noprofile", "--norc", "-i", start=True)
        pinned = os.open(path, os.O_PATH | os.O_NOFOLLOW)
        recorded = os.fstat(pinned)
        if not stat.S_ISSOCK(recorded.st_mode) or recorded.st_uid != uid:
            raise AssertionError("fixture socket ownership not established")
        server = proc_info(int(show("#{pid}")))
        pane = int(show("#{pane_pid}"))
        pane_process = proc_info(pane)
        if server is None or server[0] <= 1 or pane <= 1 or not running(server) or \
           not running(pane_process) or show("#{session_attached}") != "0":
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
        try:
            if sid is not None:
                api(sock,"DELETE","sessions/"+sid)
        finally:
            try:
                for d, mode in zip(dirs,old_modes):
                    d.chmod(mode)
            finally:
                cleanup()
