"""Interactive deterministic TUI used by verify-reconnect-browser on a disposable PTY."""
import os
import re
import select
import sys
import termios
import time
import tty

screen = {"1047": b"1047", "1049": b"1049"}[sys.argv[1]]
out = sys.stdout.buffer
saved = termios.tcgetattr(0)
try:
    tty.setraw(0)
    out.write(b"\x1b[?" + screen + b"h\x1b[?1000h\x1b[?1006h")
    # Discard the original DECSET bytes from the server's 4 MiB live replay.
    # NULs do not cause visible scrollback and compress well across the test bridge.
    for _ in range(72):
        out.write(bytes(65536))
        out.flush()
        time.sleep(0.015)

    directions = set()
    tail = b""
    for frame in range(300):
        out.write(b"\x1b[H")
        for row in range(12):
            out.write(f"WEBTERM-FIXTURE row {row:02} frame {frame:03} - mouse replay test\r\n".encode())
        out.write(b" ".join(sorted(directions)) + b"\x1b[K")
        out.flush()
        if select.select([0], [], [], 0.35)[0]:
            tail = (tail + os.read(0, 4096))[-4096:]
            for button in re.findall(rb"\x1b\[<(64|65);[0-9]+;[0-9]+M", tail):
                directions.add(b"PTY-WHEEL-UP" if button == b"64" else b"PTY-WHEEL-DOWN")
finally:
    out.write(b"\x1b[?1006l\x1b[?1000l\x1b[?" + screen + b"l")
    out.flush()
    termios.tcsetattr(0, termios.TCSANOW, saved)
