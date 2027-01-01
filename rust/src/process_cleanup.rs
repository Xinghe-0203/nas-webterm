//! Exact-process cleanup for the Linux PTY backend.
//!
//! An open /proc/<pid> directory refers to the original task even after its PID
//! is recycled. Linux pidfd_send_signal(2) accepts this descriptor (since 5.1).
//! Never reopen a PID path between matching a marker and sending a signal.
use std::fs::File;
use std::io;
use std::os::fd::AsRawFd;
use std::time::Duration;

/// Linux /proc stat fields after comm. The arbitrary process name may contain
/// spaces, ')' and non-UTF-8 bytes; only parse the requested ASCII field.
pub(crate) fn stat_field<T: std::str::FromStr>(stat: &[u8], index: usize) -> Option<T> {
    let end = stat.iter().rposition(|b| *b == b')')? + 1;
    std::str::from_utf8(&stat[end..]).ok()?.split_ascii_whitespace().nth(index)?.parse().ok()
}

pub(crate) struct Process {
    pid: u32,
    dir: File,
}

impl Process {
    pub(crate) fn open(pid: u32) -> io::Result<Self> {
        Ok(Self { pid, dir: File::open(format!("/proc/{pid}"))? })
    }

    fn read(&self, file: &str) -> io::Result<Vec<u8>> {
        std::fs::read(format!("/proc/self/fd/{}/{file}", self.dir.as_raw_fd()))
    }

    fn session_id(&self) -> Option<u32> {
        stat_field(&self.read("stat").ok()?, 3)
    }

    fn env_value(&self, key: &[u8]) -> Option<Vec<u8>> {
        let raw = self.read("environ").ok()?;
        raw.split(|b| *b == 0).find_map(|s| s.strip_prefix(key).map(|v| v.to_vec()))
    }

    fn signal(&self, signo: i32) -> io::Result<()> {
        #[cfg(target_os = "linux")]
        {
            let rc = unsafe {
                libc::syscall(libc::SYS_pidfd_send_signal, self.dir.as_raw_fd(), signo,
                    std::ptr::null::<libc::siginfo_t>(), 0u32)
            };
            if rc == 0 { Ok(()) } else { Err(io::Error::last_os_error()) }
        }
        #[cfg(not(target_os = "linux"))]
        {
            let _ = signo;
            Err(io::Error::new(io::ErrorKind::Unsupported, "requires Linux pidfd_send_signal"))
        }
    }

    /// Probe before spawning any shell: kernels / sandboxes without bound
    /// signaling get an actionable error, not an orphan or an unsafe PID fallback.
    pub(crate) fn ensure_supported() -> io::Result<()> {
        use std::sync::OnceLock;
        static READY: OnceLock<()> = OnceLock::new();
        if READY.get().is_none() {
            Self::open(std::process::id())?.signal(0)?;
            let _ = READY.set(());
        }
        Ok(())
    }

    fn send_if_present(&self, signo: i32) -> bool {
        match self.signal(signo) {
            Ok(()) => true,
            Err(e) if e.raw_os_error() == Some(libc::ESRCH) => false, // already reaped
            Err(e) => {
                crate::log_warn!("无法向已绑定的会话进程 {} 发送信号 {}: {}", self.pid, signo, e);
                false
            }
        }
    }
}

pub(crate) struct Target<'a> {
    pub leader: &'a Process,
    pub marker: &'a str,
}

fn for_each_process(mut f: impl FnMut(Process)) {
    let dir = match std::fs::read_dir("/proc") {
        Ok(d) => d,
        Err(e) => {
            crate::log_warn!("未能枚举 /proc，无法完成子进程回收: {}", e);
            return;
        }
    };
    for entry in dir.flatten() {
        let Some(pid) = entry.file_name().to_str().and_then(|n| n.parse::<u32>().ok()) else { continue };
        if pid <= 1 || pid == std::process::id() { continue; }
        match Process::open(pid) {
            Ok(process) => f(process),
            Err(e) if matches!(e.raw_os_error(), Some(libc::EMFILE | libc::ENFILE)) => {
                crate::log_warn!("进程文件描述符不足，部分会话子进程可能尚未回收: {}", e);
                break;
            }
            _ => {} // PID vanished or is not visible to this uid
        }
    }
}

pub(crate) fn kill_sessions(targets: &[Target<'_>]) {
    if targets.is_empty() { return; }
    // Keep the leaders until the end of this pass so markerless descendants
    // still in their Linux session can be recognized. A dead/recycled leader
    // may justify cleanup by its unique environment marker only, never SID alone.
    for_each_process(|process| {
        let sid = process.session_id();
        let by_sid = sid.is_some_and(|sid| targets.iter().any(|t| {
            t.leader.pid == sid && t.leader.session_id() == Some(sid)
        }));
        if by_sid && targets.iter().any(|t| t.leader.pid == process.pid) { return; }
        if by_sid || process.env_value(b"NAS_WEBTERM_SESSION=").is_some_and(|tag| {
            !tag.is_empty() && targets.iter().any(|t| t.marker.as_bytes() == tag)
        }) {
            process.send_if_present(libc::SIGKILL);
        }
    });
    for target in targets {
        target.leader.send_if_present(libc::SIGKILL);
    }
}

pub(crate) fn kill_orphans(instance: &str) -> usize {
    if instance.is_empty() { return 0; }
    let mut waiting = Vec::new();
    for_each_process(|process| {
        if process.env_value(b"NAS_WEBTERM_APP=").as_deref() == Some(instance.as_bytes())
            && process.send_if_present(libc::SIGTERM) {
            waiting.push(process); // carry the SAME descriptor across the grace period
        }
    });
    if !waiting.is_empty() {
        std::thread::sleep(Duration::from_millis(150));
        for process in &waiting {
            process.send_if_present(libc::SIGKILL);
        }
    }
    waiting.len()
}

#[cfg(all(test, target_os = "linux"))]
mod tests {
    use super::*;

    #[test]
    fn stat_field_tolerates_parentheses_and_non_utf8_process_names() {
        assert_eq!(stat_field::<u32>(b"123 (a b)\xff) S 41 42 43 0", 3), Some(43));
        assert_eq!(stat_field::<u64>(b"incomplete", 19), None);
    }

    #[test]
    fn handle_does_not_signal_after_child_is_reaped() {
        Process::ensure_supported().unwrap();
        let mut child = std::process::Command::new("true").spawn().unwrap();
        let handle = Process::open(child.id()).unwrap();
        child.wait().unwrap();
        assert_eq!(handle.signal(0).unwrap_err().raw_os_error(), Some(libc::ESRCH));
    }

    #[test]
    fn orphan_cleanup_keeps_other_instances_running() {
        struct Fixture(std::process::Child);
        impl Drop for Fixture { fn drop(&mut self) { let _ = self.0.kill(); let _ = self.0.wait(); } }
        let key = format!("nwt-orphan-fixture-{}", std::process::id());
        let spawn = |app: &str| {
            let mut fixture = Fixture(std::process::Command::new("sleep")
                .arg("10").env("NAS_WEBTERM_APP", app).spawn().unwrap());
            // spawn() may return before the kernel exposes the child's new
            // environment through /proc during exec. An orphan fixture is
            // meaningful only once the exact marker is visible to our reader.
            // Wait for each owned child, never retry or weaken kill_orphans.
            let process = Process::open(fixture.0.id()).unwrap();
            let deadline = std::time::Instant::now() + Duration::from_secs(2);
            loop {
                assert!(fixture.0.try_wait().unwrap().is_none(),
                        "orphan fixture exited before its marker was visible");
                if process.env_value(b"NAS_WEBTERM_APP=").as_deref() == Some(app.as_bytes()) {
                    break;
                }
                assert!(std::time::Instant::now() < deadline,
                        "orphan fixture marker did not become visible");
                std::thread::sleep(Duration::from_millis(5));
            }
            fixture
        };
        let mut owned = spawn(&key);
        let mut other = spawn(&format!("{key}-other"));
        assert_eq!(kill_orphans(&key), 1);
        use std::os::unix::process::ExitStatusExt;
        assert!(matches!(owned.0.wait().unwrap().signal(), Some(libc::SIGTERM | libc::SIGKILL)));
        assert!(other.0.try_wait().unwrap().is_none());
    }
}
