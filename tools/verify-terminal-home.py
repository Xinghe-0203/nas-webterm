#!/usr/bin/env python3
"""Exercise the real privileged terminal launcher against a dedicated CI account.

The CI workflow creates this account with --no-create-home and a private
temporary parent. No existing account's home or user record is modified.
"""
import errno
import http.client
import json
import os
from pathlib import Path
import pty
import pwd
import select
import shlex
import socket
import subprocess
import sys
import time


def check(ok, detail):
    if not ok:
        raise AssertionError(detail)


def run_shell(exe, account, cwd, want_rc, want_pwd=None, warning=False):
    master, slave = pty.openpty()
    cmd = ('printf "NWT_CWD=%s\\nNWT_PWD=%s\\nNWT_HOME=%s\\nNWT_UID=%s\\n" '
           '"$(pwd)" "$PWD" "$HOME" "$(id -u)"')
    child = None
    chunks = []
    try:
        child = subprocess.Popen(
            [str(exe), "--internal-launch-terminal", f"{account.pw_name}:{account.pw_uid}",
             str(cwd), "/bin/sh", "-c", cmd],
            stdin=slave, stdout=slave, stderr=slave, cwd="/",
            env={"PATH": "/usr/bin:/bin", "LANG": "C.UTF-8"}, start_new_session=True,
        )
        os.close(slave)
        slave = -1
        deadline = time.monotonic() + 10
        while time.monotonic() < deadline:
            readable, _, _ = select.select([master], [], [], 0.1)
            if readable:
                try:
                    block = os.read(master, 4096)
                except OSError as e:
                    if e.errno == errno.EIO:
                        break
                    raise
                if not block:
                    break
                chunks.append(block)
            elif child.poll() is not None:
                break
        rc = child.wait(timeout=2)
        output = b"".join(chunks).decode("utf-8", "replace").replace("\r\n", "\n")
        check(rc == want_rc, f"path={cwd}, rc={rc}, output={output!r}")
        check(("本次终端从 / 开始" in output) == warning, output)
        if want_pwd is None:
            check("NWT_UID=" not in output, "shell ran after explicit directory rejection")
        else:
            lines = set(output.splitlines())
            check({f"NWT_CWD={want_pwd}", f"NWT_PWD={want_pwd}", f"NWT_HOME={account.pw_dir}",
                   f"NWT_UID={account.pw_uid}"} <= lines, output)
    finally:
        if slave >= 0:
            os.close(slave)
        os.close(master)
        if child is not None and child.poll() is None:
            child.kill()
            child.wait()


class UnixHTTP(http.client.HTTPConnection):
    def __init__(self, path):
        super().__init__("localhost", timeout=4)
        self.path = path

    def connect(self):
        self.sock = socket.socket(socket.AF_UNIX)
        self.sock.settimeout(4)
        self.sock.connect(str(self.path))


def call_api(path, method, endpoint, body=None):
    conn = UnixHTTP(path)
    headers = {"Host": "localhost", "X-Trim-Isadmin": "true",
               "X-Nas-Webterm-Client": "1", "Content-Type": "application/json"}
    try:
        conn.request(method, "/app/nas-webterm/api/" + endpoint,
                     None if body is None else json.dumps(body), headers)
        res = conn.getresponse()
        return res.status, json.loads(res.read())
    finally:
        conn.close()


def run_service_home(exe, pw, fixture, explicit_default):
    # Full Config::parse -> Session::spawn -> account::launch path; direct
    # launcher tests alone would miss a bug that expands ~ too early.
    ui = fixture / "ui"
    scratch = fixture / "probe"
    ui.mkdir(mode=0o755)
    scratch.mkdir(mode=0o700)
    os.chown(scratch, pw.pw_uid, pw.pw_gid)
    (ui / "index.html").write_text("fixture")
    output = scratch / "facts.txt"
    sock = fixture / "app.sock"
    args = [str(exe), "--socket", str(sock), "--ui-dir", str(ui),
            "--terminal-identity", f"{pw.pw_name}:{pw.pw_uid}", "--shell", "/bin/sh",
            "--require-admin", "true", "--no-ai"]
    if explicit_default:
        args += ["--cwd", "~"]
    service = subprocess.Popen(args, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                               stderr=subprocess.DEVNULL, cwd="/",
                               env={"PATH": "/usr/bin:/bin", "LANG": "C.UTF-8"})
    try:
        for _ in range(100):
            if sock.exists():
                break
            check(service.poll() is None, "test service exited")
            time.sleep(0.05)
        check(sock.exists(), "private gateway unavailable")
        for _ in range(100):
            try:
                res, meta = call_api(sock, "GET", "config")
                break
            except OSError:
                check(service.poll() is None, "test service exited")
                time.sleep(0.05)
        else:
            raise AssertionError("private gateway not ready")
        check(res == 200 and meta["data"]["cwd"] == pw.pw_dir, meta)
        cmd = ('printf "NWT_CWD=%s\\nNWT_PWD=%s\\nNWT_HOME=%s\\nNWT_UID=%s\\n" '
               '"$(pwd)" "$PWD" "$HOME" "$(id -u)" > ' + shlex.quote(str(output)))
        status, session = call_api(sock, "POST", "sessions", {"cmd": cmd})
        check(status == 200, session)
        for _ in range(100):
            if output.is_file() and f"NWT_UID={pw.pw_uid}" in output.read_text():
                break
            time.sleep(0.07)
        check(output.is_file(), "no actual PTY login evidence")
        lines = set(output.read_text().splitlines())
        check({"NWT_CWD=/", "NWT_PWD=/", f"NWT_HOME={pw.pw_dir}", f"NWT_UID={pw.pw_uid}"} <= lines, lines)
        call_api(sock, "DELETE", "sessions/" + session["data"]["id"])
    finally:
        service.terminate()
        try:
            service.wait(timeout=10)
        except subprocess.TimeoutExpired:
            service.kill()
            service.wait()
        if output.exists():
            output.unlink()
        scratch.rmdir()
        (ui / "index.html").unlink()
        ui.rmdir()
        if sock.exists():
            sock.unlink()
        # The socket implementation intentionally retains a stable lock inode.
        # This temporary service is stopped; no process will reuse this fixture.
        (fixture / "app.sock.lock").unlink(missing_ok=True)


def main(exe, user, fixture):
    check(os.geteuid() == 0, "requires isolated CI root")
    fixture = fixture.resolve(strict=True)
    pw = pwd.getpwnam(user)
    home = Path(pw.pw_dir)
    # Hard limit mutations to the generated test account's own new /tmp leaf.
    check(user.startswith("nwt-home-") and 1000 <= pw.pw_uid < 65534 and pw.pw_gid != 0,
          "requires dedicated ordinary CI fixture account")
    check(fixture.parent == Path("/tmp") and fixture.name.startswith("nwt-pty-home.")
          and fixture.stat().st_uid == 0 and home == fixture / "home"
          and not home.exists() and not home.is_symlink(), "unexpected home fixture")
    run_shell(exe, pw, "~", 0, "/", True)
    run_shell(exe, pw, home, 126)
    run_service_home(exe, pw, fixture, False)
    run_service_home(exe, pw, fixture, True)
    check(not home.exists(), "launcher must not create a home")
    try:
        # Root-owned inaccessible directory, as can occur on an uninitialized NAS.
        home.mkdir(mode=0o700)
        run_shell(exe, pw, "~", 0, "/", True)
        run_shell(exe, pw, home, 126)
        check(home.stat().st_uid == 0, "launcher altered inaccessible home ownership")
        os.chown(home, pw.pw_uid, pw.pw_gid)
        run_shell(exe, pw, "~", 0, str(home))
        run_shell(exe, pw, home, 0, str(home))
    finally:
        home.rmdir()
    # The fallback must not silently forgive arbitrary explicit paths for root.
    root = pwd.getpwnam("root")
    run_shell(exe, root, home, 126)
    check(Path(root.pw_dir).is_dir(), "CI root must have its normal existing home")
    run_shell(exe, root, "~", 0, root.pw_dir)
    print("PASS: real PTY launcher missing/inaccessible/valid home, explicit path denial, actual PWD, preserved HOME and UID.")


if __name__ == "__main__":
    main(Path(sys.argv[1]).resolve(strict=True), sys.argv[2], Path(sys.argv[3]))
