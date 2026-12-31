//! Ownership of the fnOS gateway's Unix endpoint, shared by both editions.
use std::{
    ffi::OsString,
    fs::{self, File, Metadata, OpenOptions},
    io::{self, ErrorKind},
    os::unix::{
        fs::{FileTypeExt, MetadataExt, OpenOptionsExt},
        io::AsRawFd,
    },
    path::{Path, PathBuf},
    time::Duration,
};
use tokio::net::{UnixListener, UnixStream};

pub struct SocketGuard {
    path: PathBuf,
    identity: (u64, u64),
    // Keep the lock for the entire lifetime, including Drop. Never unlink the
    // lock file: waiters must always agree on the same inode across restarts.
    _lock: File,
}

fn identity(meta: &Metadata) -> (u64, u64) {
    (meta.dev(), meta.ino())
}

impl Drop for SocketGuard {
    fn drop(&mut self) {
        if let Ok(meta) = fs::symlink_metadata(&self.path) {
            if meta.file_type().is_socket() && identity(&meta) == self.identity {
                let _ = fs::remove_file(&self.path);
            }
        }
    }
}

fn instance_lock(path: &Path) -> io::Result<File> {
    let mut name = OsString::from(path);
    name.push(".lock");
    let file = OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .mode(0o600)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(name)?;
    let meta = file.metadata()?;
    if !meta.is_file()
        || meta.uid() != unsafe { libc::geteuid() }
        || meta.nlink() != 1
        || meta.mode() & 0o077 != 0
    {
        return Err(io::Error::new(
            ErrorKind::PermissionDenied,
            "不安全的 socket 实例锁",
        ));
    }
    // flock is tied to this open file description, so SIGKILL releases it too.
    if unsafe { libc::flock(file.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) } == -1 {
        return Err(io::Error::last_os_error());
    }
    Ok(file)
}

/// The lock serializes a stale-path recovery across cooperating processes.
/// For older versions / other listeners which do not use this lock, only an
/// explicitly refused connect is evidence of a stale owned stream endpoint.
pub async fn bind(path: &Path) -> io::Result<(UnixListener, SocketGuard)> {
    if let Some(dir) = path.parent().filter(|p| !p.as_os_str().is_empty()) {
        fs::create_dir_all(dir)?;
    }
    let lock = instance_lock(path)?;
    let listener = match UnixListener::bind(path) {
        Ok(listener) => listener,
        Err(busy) if busy.kind() == ErrorKind::AddrInUse => {
            let old = fs::symlink_metadata(path)?;
            if !old.file_type().is_socket() || old.uid() != unsafe { libc::geteuid() } {
                return Err(busy);
            }
            // A full accept queue or a slow/broken peer is not a stale socket.
            match tokio::time::timeout(Duration::from_millis(400), UnixStream::connect(path)).await
            {
                Ok(Err(e)) if e.kind() == ErrorKind::ConnectionRefused => {}
                _ => return Err(busy),
            }
            let current = fs::symlink_metadata(path)?;
            if !current.file_type().is_socket() || identity(&current) != identity(&old) {
                return Err(busy);
            }
            fs::remove_file(path)?;
            UnixListener::bind(path)?
        }
        Err(e) => return Err(e),
    };
    let meta = fs::symlink_metadata(path)?;
    let guard = SocketGuard {
        path: path.to_owned(),
        identity: identity(&meta),
        _lock: lock,
    };
    Ok((listener, guard))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{
        os::unix::fs::symlink,
        os::unix::net::UnixListener as StdListener,
        sync::atomic::{AtomicU64, Ordering},
    };
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    struct Lab(PathBuf);
    impl Lab {
        fn new() -> Self {
            static NEXT: AtomicU64 = AtomicU64::new(0);
            let path = std::env::temp_dir().join(format!(
                "nwt-sock-{}-{}",
                std::process::id(),
                NEXT.fetch_add(1, Ordering::Relaxed)
            ));
            fs::create_dir(&path).unwrap();
            Self(path)
        }
        fn socket(&self) -> PathBuf {
            self.0.join("app.sock")
        }
    }
    impl Drop for Lab {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn instance_lock_serializes_only_the_same_path_and_survives_reopen() {
        let lab = Lab::new();
        let path = lab.socket();
        let first = instance_lock(&path).unwrap();
        assert!(instance_lock(&path).is_err());
        assert!(instance_lock(&lab.0.join("other.sock")).is_ok());
        let id = identity(&first.metadata().unwrap());
        drop(first);
        let second = instance_lock(&path).unwrap();
        assert_eq!(identity(&second.metadata().unwrap()), id);
    }

    #[tokio::test]
    async fn duplicate_preserves_live_endpoint_and_clean_restart() {
        let lab = Lab::new();
        let path = lab.socket();
        let (first, owner) = bind(&path).await.unwrap();
        assert!(bind(&path).await.is_err());
        let mut client = UnixStream::connect(&path).await.unwrap();
        let (mut peer, _) = first.accept().await.unwrap();
        client.write_all(b"ok").await.unwrap();
        let mut buf = [0; 2];
        peer.read_exact(&mut buf).await.unwrap();
        assert_eq!(buf, *b"ok");
        drop(first);
        drop(owner);
        assert!(!path.exists());
        assert!(bind(&path).await.is_ok());
    }

    #[tokio::test]
    async fn legacy_live_listener_preserved_but_stale_socket_recovers() {
        let lab = Lab::new();
        let path = lab.socket();
        let legacy = StdListener::bind(&path).unwrap();
        let old = identity(&fs::symlink_metadata(&path).unwrap());
        assert!(bind(&path).await.is_err());
        assert_eq!(identity(&fs::symlink_metadata(&path).unwrap()), old);
        drop(legacy);
        let (listener, owner) = bind(&path).await.unwrap();
        assert!(UnixStream::connect(&path).await.is_ok());
        drop(listener);
        drop(owner);
        assert!(!path.exists());
    }

    #[tokio::test]
    async fn files_and_symlinks_are_not_removed_even_if_target_is_a_socket() {
        let lab = Lab::new();
        let path = lab.socket();
        fs::write(&path, b"unchanged").unwrap();
        assert!(bind(&path).await.is_err());
        assert_eq!(fs::read(&path).unwrap(), b"unchanged");
        fs::remove_file(&path).unwrap();
        let other = lab.0.join("other");
        let _other = StdListener::bind(&other).unwrap();
        symlink(&other, &path).unwrap();
        assert!(bind(&path).await.is_err());
        assert_eq!(fs::read_link(&path).unwrap(), other);
    }

    #[tokio::test]
    async fn guard_never_unlinks_replacement() {
        let lab = Lab::new();
        let path = lab.socket();
        let (_first, owner) = bind(&path).await.unwrap();
        fs::remove_file(&path).unwrap();
        let _second = StdListener::bind(&path).unwrap();
        drop(owner);
        assert!(UnixStream::connect(&path).await.is_ok());
    }
}
