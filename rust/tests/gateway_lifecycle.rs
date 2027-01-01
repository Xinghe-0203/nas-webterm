//! Exercises the packaged server's gateway lifecycle (no fnOS / model API required).
#![cfg(all(target_os = "linux", not(feature="store")))] // manual-edition authentication fixture

use std::{
    fs,
    io::{Read, Write},
    os::unix::{fs::DirBuilderExt, net::UnixStream},
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    thread::sleep,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

struct Lab(PathBuf);
impl Drop for Lab {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}
struct Server(Child);
impl Drop for Server {
    fn drop(&mut self) {
        if self.0.try_wait().ok().flatten().is_none() {
            let _ = self.0.kill();
            let _ = self.0.wait();
        }
    }
}

fn spawn(dir: &Path) -> Server {
    let socket = dir.join("app.sock");
    Server(
        Command::new(env!("CARGO_BIN_EXE_nas-webterm"))
            .args(["--no-ai", "--socket"])
            .arg(socket)
            .arg("--app-name")
            .arg("socket-lifecycle-integration")
            .arg("--cwd")
            .arg(dir)
            .env("TMPDIR", dir)
            .env("TOKIO_WORKER_THREADS", "2")
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::inherit())
            .spawn()
            .unwrap(),
    )
}

fn request(dir: &Path, route: &str, admin: Option<&str>) -> std::io::Result<String> {
    let mut stream = UnixStream::connect(dir.join("app.sock"))?;
    let timeout = Some(Duration::from_secs(1));
    stream.set_read_timeout(timeout)?;
    stream.set_write_timeout(timeout)?;
    let header = admin
        .map(|v| format!("X-Trim-Isadmin: {v}\r\n"))
        .unwrap_or_default();
    write!(stream, "GET /app/nas-webterm/api/{route} HTTP/1.1\r\nHost: localhost\r\n{header}Connection: close\r\n\r\n")?;
    let mut out = String::new();
    stream.read_to_string(&mut out)?;
    Ok(out)
}
fn healthy(dir: &Path) -> bool {
    request(dir, "healthz", None).is_ok_and(|response| {
        response.starts_with("HTTP/1.1 200 ") && response.contains("\"ok\":true")
    })
}
fn wait_for(mut f: impl FnMut() -> bool, message: &str) {
    let end = Instant::now() + Duration::from_secs(10);
    while !f() {
        assert!(Instant::now() < end, "{message}");
        sleep(Duration::from_millis(30));
    }
}

fn terminate(child: &mut Server) {
    assert_eq!(
        unsafe { libc::kill(child.0.id() as libc::pid_t, libc::SIGTERM) },
        0
    );
    wait_for(
        || child.0.try_wait().unwrap().is_some(),
        "SIGTERM did not stop service",
    );
    assert!(child.0.wait().unwrap().success());
}

#[test]
fn duplicate_start_crash_recovery_and_clean_shutdown() {
    // Keep the pathname short even if CI uses a deep checkout (sun_path limit).
    let stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let dir = PathBuf::from("/tmp").join(format!("nwt-life-{}-{stamp}", std::process::id()));
    fs::DirBuilder::new().mode(0o700).create(&dir).unwrap();
    let lab = Lab(dir);
    let mut first = spawn(&lab.0);
    wait_for(|| healthy(&lab.0), "initial gateway did not become healthy");
    // Real HTTP through a private disposable Unix endpoint. These are
    // ordinary gateway metadata fixtures, not a real NAS gateway/login test.
    assert!(request(&lab.0, "config", None)
        .unwrap()
        .starts_with("HTTP/1.1 403 "));
    assert!(request(&lab.0, "config", Some("false"))
        .unwrap()
        .starts_with("HTTP/1.1 403 "));
    assert!(request(&lab.0, "config", Some("true"))
        .unwrap()
        .starts_with("HTTP/1.1 200 "));
    let mut duplicate = spawn(&lab.0);
    wait_for(
        || duplicate.0.try_wait().unwrap().is_some(),
        "duplicate did not exit",
    );
    assert!(!duplicate.0.wait().unwrap().success());
    assert!(healthy(&lab.0));

    first.0.kill().unwrap();
    first.0.wait().unwrap();
    assert!(
        lab.0.join("app.sock").exists(),
        "crash fixture did not leave a stale endpoint"
    );
    let mut replacement = spawn(&lab.0);
    wait_for(
        || healthy(&lab.0),
        "gateway did not recover its stale endpoint",
    );
    terminate(&mut replacement);
    assert!(!lab.0.join("app.sock").exists());

    // A replacement namespace entry must survive shutdown of the original owner.
    let mut last = spawn(&lab.0);
    wait_for(|| healthy(&lab.0), "clean restart did not become healthy");
    let endpoint = lab.0.join("app.sock");
    fs::remove_file(&endpoint).unwrap();
    fs::write(&endpoint, b"keep").unwrap();
    terminate(&mut last);
    assert_eq!(fs::read(&endpoint).unwrap(), b"keep");
}
