//! Attach to an existing, OS-user-owned tmux server. This mode runs **inside**
//! the selected login shell, after account switching, never in the web service.
//! The package does not create or exempt background processes from PTY cleanup.
use std::fs;
use std::os::fd::AsRawFd;
use std::os::unix::fs::{FileTypeExt, MetadataExt, OpenOptionsExt};
use std::os::unix::net::UnixStream;
use std::os::unix::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::Command;

/// Keep editions from implicitly attaching to each other's workspaces.
pub fn socket_label() -> &'static str {
    if crate::config::AI_FEATURE { "nas-webterm-assistant" } else { "nas-webterm" }
}

fn valid_name(name: &str) -> bool {
    let s = name.as_bytes();
    (1..=48).contains(&s.len()) && s[0].is_ascii_alphanumeric()
        && s.iter().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
}

fn check_socket(base: &Path, uid: u32) -> Result<PathBuf, String> {
    // The fixed /tmp parent is a system directory. Do not follow a symlink
    // planted in its shared namespace, even if this client happens to be root.
    let dir = base.join(format!("tmux-{uid}"));
    let meta = fs::symlink_metadata(&dir).map_err(|_| "未找到此账户的 tmux 私有目录；请先通过 SSH 创建工作区".to_owned())?;
    if !meta.is_dir() || meta.uid() != uid || meta.mode() & 0o077 != 0 {
        return Err("tmux 目录不属于当前账户、是链接或向其他用户开放，已拒绝连接".into());
    }
    let path = dir.join(socket_label());
    let meta = fs::symlink_metadata(&path).map_err(|_| "未找到此版本的 tmux 服务；请以同一系统账户从 SSH 创建工作区".to_owned())?;
    if !meta.file_type().is_socket() || meta.uid() != uid {
        return Err("tmux 入口不是当前账户拥有的 Unix 套接字，已拒绝连接".into());
    }
    Ok(path)
}

/// Resolve symlinks once, then use only the canonical path beneath trusted
/// directories. No user-writable component is acceptable for a privileged binary.
fn system_binary(path: &Path) -> Option<PathBuf> {
    let path = path.canonicalize().ok()?;
    let mut chain = path.ancestors();
    let exe = fs::metadata(chain.next()?).ok()?;
    if !exe.is_file() || exe.uid() != 0 || exe.mode() & 0o6022 != 0 || exe.mode() & 0o111 == 0 { return None; }
    if !chain.all(|p| fs::metadata(p).is_ok_and(|m| m.is_dir() && m.uid() == 0 && m.mode() & 0o022 == 0)) { return None; }
    Some(path)
}

fn values<'a>(status: &'a str, key: &str) -> Option<Vec<&'a str>> {
    status.lines().find_map(|line| line.strip_prefix(key)).map(|s| s.split_ascii_whitespace().collect())
}
fn ids(status: &str, key: &str) -> Option<Vec<u32>> {
    values(status, key)?.into_iter().map(|s| s.parse().ok()).collect()
}

/// A user may have a different group/capability set in SSH. Never attach a
/// restricted terminal to a server which can grant it a broader privilege set.
fn compatible(uid: u32, ours: &str, server: &str) -> bool {
    let check = || -> Option<bool> {
        if ids(server, "Uid:")? != [uid; 4] { return Some(false); }
        let nnp = |s: &str| match values(s, "NoNewPrivs:")?.as_slice() {
            ["1"] => Some(true), ["0"] => Some(false), _ => None,
        };
        let server_nnp = nnp(server)?;
        if nnp(ours)? && !server_nnp { return Some(false); }
        let allowed = [ids(ours, "Gid:")?, ids(ours, "Groups:")?].concat();
        let their = [ids(server, "Gid:")?, ids(server, "Groups:")?].concat();
        if !their.iter().all(|id| allowed.contains(id)) { return Some(false); }
        // CapBnd alone grants no capabilities; with irreversible NNP=1 the
        // external unprivileged SSH server cannot gain file capabilities on
        // exec. Such an account also cannot reduce its bounding set without
        // CAP_SETPCAP. Compare its *usable* and inheritable sets in either case.
        for key in ["CapPrm:", "CapEff:", "CapAmb:", "CapInh:", "CapBnd:"] {
            if key == "CapBnd:" && server_nnp { continue; }
            let bits = |s: &str| u128::from_str_radix(values(s, key)?.first()?, 16).ok();
            if bits(server)? & !bits(ours)? != 0 { return Some(false); }
        }
        Some(true)
    };
    check() == Some(true)
}

fn checked_handle(path: &Path, uid: u32) -> Result<(fs::File, PathBuf), String> {
    let file = fs::OpenOptions::new().read(true)
        .custom_flags(libc::O_PATH | libc::O_NOFOLLOW).open(path).map_err(|e| format!("无法绑定工作区套接字：{e}"))?;
    let meta = file.metadata().map_err(|e| e.to_string())?;
    if !meta.file_type().is_socket() || meta.uid() != uid { return Err("工作区套接字身份已变化".into()); }
    // Probe and tmux must connect to this exact inode, not reopen a pathname that
    // may now identify a different (even legitimate, restarted) server.
    let pinned = PathBuf::from(format!("/proc/self/fd/{}", file.as_raw_fd()));
    let stream = UnixStream::connect(&pinned).map_err(|e| format!("无法连接已有 tmux 服务：{e}"))?;
    let mut cred: libc::ucred = unsafe { std::mem::zeroed() };
    let mut len = std::mem::size_of_val(&cred) as libc::socklen_t;
    let rc = unsafe { libc::getsockopt(stream.as_raw_fd(), libc::SOL_SOCKET, libc::SO_PEERCRED,
        (&mut cred as *mut libc::ucred).cast(), &mut len) };
    if rc != 0 || len as usize != std::mem::size_of_val(&cred) || cred.uid != uid || cred.pid <= 0 {
        return Err("无法验证 tmux 服务所属账户".into());
    }
    let ours = fs::read_to_string("/proc/self/status").map_err(|_| "无法读取当前进程的权限".to_owned())?;
    let server = fs::read_to_string(format!("/proc/{}/status", cred.pid)).map_err(|_| "无法验证 tmux 服务的权限".to_owned())?;
    if !compatible(uid, &ours, &server) {
        return Err("tmux 服务的权限范围与当前终端不兼容；请用同一账户、相同组与 setpriv --no-new-privs 创建独立服务".into());
    }
    // The helper is a single-purpose CLI before any runtime/worker thread is
    // created. Inherit only this already-validated O_PATH fd into the client.
    if unsafe { libc::fcntl(file.as_raw_fd(), libc::F_SETFD, 0) } < 0 {
        return Err("不能向 tmux 客户端传递已校验的套接字".into());
    }
    Ok((file, pinned))
}

fn command(binary: &Path, socket: &Path, name: &str) -> Command {
    let mut cmd = Command::new(binary);
    // -N never starts a server; -E does not copy the web client's environment
    // into the persistent session. '=' means exact name (no fuzzy/prefix match).
    // Do NOT detach another client or run a shell/command on the server.
    cmd.args(["-N", "-S"]).arg(socket)
        .args(["attach-session", "-E", "-t"]).arg(format!("={name}"))
        .env_remove("TMUX").env_remove("TMUX_TMPDIR")
        .env_remove("LISTEN_FDS").env_remove("LISTEN_PID").env_remove("LISTEN_FDNAMES");
    cmd
}

/// The helper is neither setuid nor an authentication endpoint. It inherits
/// the effective UID and PTY of its caller; a username/socket path is not an option.
pub fn attach(args: &[String]) -> Result<(), String> {
    let [name] = args else { return Err("用法：--attach-workspace NAME".into()); };
    if !valid_name(name) { return Err("工作区名限 1–48 位 ASCII 字母、数字、下划线或连字符，首字符须为字母或数字".into()); }
    let uid = unsafe { libc::geteuid() };
    if uid != unsafe { libc::getuid() } || unsafe { libc::getgid() != libc::getegid() } {
        return Err("不接受 setuid/setgid 客户端".into());
    }
    // Do not take an executable from PATH. An unprivileged account may
    // install its own tmux privately without installing anything systemwide.
    let system = ["/usr/bin/tmux", "/bin/tmux", "/usr/local/bin/tmux"]
        .into_iter().map(Path::new).find_map(system_binary);
    let bin = system.or_else(|| {
        if uid == 0 { return None; }
        let home = PathBuf::from(std::env::var_os("HOME")?);
        if !home.is_absolute() { return None; }
        let exe = home.join(".local/bin/tmux");
        let m = fs::symlink_metadata(&exe).ok()?;
        (m.is_file() && m.uid() == uid && m.mode() & 0o6022 == 0 && m.mode() & 0o100 != 0)
            .then_some(exe)
    }).ok_or_else(|| "未安装受支持的 tmux；普通终端不受影响".to_owned())?;
    let socket = check_socket(Path::new("/tmp"), uid)?;
    let (_handle, pinned) = checked_handle(&socket, uid)?;
    let e = command(&bin, &pinned, name).exec();
    Err(format!("启动 tmux 客户端失败：{e}"))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn exact_names_exclude_tmux_and_shell_control_syntax() {
        for s in ["build", "run_42", "A-1"] { assert!(valid_name(s)); }
        for s in ["", "-x", ".run", "a.b", "a:b", "a b", "$1", "=x", "a;id", "ab\nc", "../build", "中文"] {
            assert!(!valid_name(s), "{s:?}");
        }
        assert!(valid_name(&"x".repeat(48)));
        assert!(!valid_name(&"x".repeat(49)));
        assert_eq!(command(Path::new("tmux"), Path::new("/tmp/test"), "ci").get_args().collect::<Vec<_>>(),
            ["-N", "-S", "/tmp/test", "attach-session", "-E", "-t", "=ci"]);
    }

    #[test]
    fn server_cannot_expand_uid_groups_caps_or_new_privileges() {
        let status = "Uid: 1000 1000 1000 1000\nGid: 1000 1000 1000 1000\nGroups: 1000 1001\nNoNewPrivs: 1\nCapInh: 0\nCapPrm: 0\nCapEff: 0\nCapAmb: 0\nCapBnd: ff\n";
        assert!(compatible(1000, status, status));
        assert!(compatible(1000, status, &status.replace("CapBnd: ff", "CapBnd: fff")));
        let plain = status.replace("NoNewPrivs: 1", "NoNewPrivs: 0");
        assert!(!compatible(1000, &plain, &plain.replace("CapBnd: ff", "CapBnd: fff")));
        for (old, new) in [("NoNewPrivs: 1", "NoNewPrivs: 0"), ("Groups: 1000", "Groups: 0"),
            ("1000 1000 1000 1000", "1000 0 1000 1000"), ("CapEff: 0", "CapEff: 2"),
            ("CapAmb: 0", "CapAmb: broken")] {
            assert!(!compatible(1000, status, &status.replace(old, new)), "{old}");
        }
    }

    #[test]
    fn rejects_untrusted_or_non_socket_endpoints() {
        use std::os::unix::fs::{symlink, PermissionsExt};
        let uid = unsafe { libc::geteuid() };
        let tmp = std::env::temp_dir().join(format!("nwt-workspace-{}-{}", std::process::id(),
            std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos()));
        fs::create_dir(&tmp).unwrap();
        let dir = tmp.join(format!("tmux-{uid}"));
        let safe = tmp.join("user");
        fs::create_dir(&safe).unwrap();
        fs::set_permissions(&safe, fs::Permissions::from_mode(0o700)).unwrap();
        symlink(&safe, &dir).unwrap();
        assert!(check_socket(&tmp, uid).unwrap_err().contains("目录不属于"));
        fs::remove_file(&dir).unwrap();
        fs::rename(&safe, &dir).unwrap();
        fs::set_permissions(&dir, fs::Permissions::from_mode(0o750)).unwrap();
        assert!(check_socket(&tmp, uid).unwrap_err().contains("目录不属于"));
        fs::set_permissions(&dir, fs::Permissions::from_mode(0o700)).unwrap();
        let path = dir.join(socket_label());
        fs::write(&path, "").unwrap();
        assert!(check_socket(&tmp, uid).unwrap_err().contains("套接字"));
        fs::remove_file(&path).unwrap();
        symlink(&safe, &path).unwrap();
        assert!(check_socket(&tmp, uid).unwrap_err().contains("套接字"));
        fs::remove_dir_all(tmp).unwrap();
    }
}
