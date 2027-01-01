//! Store builds run as the single fnOS-created package user, never as an administrator.
use crate::account::Identity;
use std::{io, os::unix::fs::MetadataExt, path::Path};

pub fn name() -> &'static str {
    if crate::config::AI_FEATURE {
        "nas-webterm-ai"
    } else {
        "nas-webterm"
    }
}

pub fn identity(home: &Path) -> Result<Identity, String> {
    let uid = unsafe { libc::geteuid() };
    let gid = unsafe { libc::getegid() };
    if [0, 65534, u32::MAX].contains(&uid) || [0, 65534, u32::MAX].contains(&gid) {
        return Err("商店版必须由独立、非特权的应用账号启动，拒绝 root 或匿名身份".into());
    }
    let mut id = Identity::lookup(name(), uid, true)?;
    // In fnOS 1.2.1202's native App Center callbacks, passwd reports
    // AppUsers as the NSS primary group, but all actual GIDs and supplementary
    // groups use ONLY the edition-specific group. Do not grant AppUsers
    // access to ordinary shell processes just because passwd mentions it.
    let own_group = named_group(name())?.ok_or("找不到应用专用用户组")?;
    let platform_group = named_group("AppUsers")?;
    if Some(own_group) == platform_group
        || !permitted_group(id.gid, &[Some(own_group), platform_group])
        || gid != own_group
    {
        return Err("商店版进程必须使用本应用专属用户组，不可使用 AppUsers 共享组".into());
    }
    let status =
        std::fs::read_to_string("/proc/self/status").map_err(|_| "不能验证应用账号权限")?;
    validate_status(&status, uid, gid, &[Some(own_group)])?;
    // Terminal launch cannot call setgroups/setgid. Preserve the verified
    // edition-specific group as selected by the App Center, never change it.
    id.gid = gid;
    // /var/apps/<id>/var can itself be a platform-managed symlink; the private
    // directory immediately underneath it must be a real, owned directory.
    let meta = home
        .symlink_metadata()
        .map_err(|_| "应用专用主目录不可访问")?;
    if !home.is_absolute()
        || !meta.is_dir()
        || meta.uid() != uid
        || meta.gid() != gid
        || meta.mode() & 0o7777 != 0o700
    {
        return Err("应用专用主目录必须是该账号和组拥有的 0700 目录".into());
    }
    id.home = home
        .canonicalize()
        .map_err(|_| "应用主目录无效")?
        .into_os_string()
        .into_string()
        .map_err(|_| "应用主目录须为 UTF-8")?;
    // A system service account is intentionally nologin for SSH. This fixed
    // interactive program runs as the existing account; never edit passwd.
    id.login_shell = "/bin/bash".into();
    if !crate::account::trusted_root_shell(Path::new(&id.login_shell)) {
        return Err("找不到可信的系统 /bin/bash".into());
    }
    Ok(id)
}

fn permitted_group(gid: u32, allowed: &[Option<u32>]) -> bool {
    ![0, 65534, u32::MAX].contains(&gid) && allowed.contains(&Some(gid))
}

fn named_group(name: &str) -> Result<Option<u32>, String> {
    use std::ffi::{CStr, CString};
    let input = CString::new(name).map_err(|_| "应用组名无效")?;
    let mut buf = vec![0u8; 4096];
    loop {
        let mut gr = std::mem::MaybeUninit::<libc::group>::uninit();
        let mut result = std::ptr::null_mut();
        let rc = unsafe {
            libc::getgrnam_r(
                input.as_ptr(),
                gr.as_mut_ptr(),
                buf.as_mut_ptr().cast(),
                buf.len(),
                &mut result,
            )
        };
        if rc == libc::ERANGE && buf.len() < 1024 * 1024 {
            buf.resize(buf.len() * 2, 0);
            continue;
        }
        if rc != 0 {
            return Err("无法确认应用用户组".into());
        }
        if result.is_null() {
            return Ok(None);
        }
        let gr = unsafe { gr.assume_init() };
        if gr.gr_name.is_null()
            || unsafe { CStr::from_ptr(gr.gr_name) } != input.as_c_str()
            || [0, 65534, u32::MAX].contains(&gr.gr_gid)
        {
            return Err("应用用户组非法或特权过高".into());
        }
        return Ok(Some(gr.gr_gid));
    }
}

fn validate_status(
    status: &str,
    uid: u32,
    gid: u32,
    allowed: &[Option<u32>],
) -> Result<(), String> {
    let tokens = |name: &str| {
        status
            .lines()
            .find_map(|l| l.strip_prefix(name))
            .map(str::split_ascii_whitespace)
    };
    let ids = |name: &str| {
        tokens(name)?
            .map(|v| v.parse::<u32>().ok())
            .collect::<Option<Vec<_>>>()
    };
    if !permitted_group(gid, allowed)
        || [0, 65534, u32::MAX].contains(&uid)
        || ids("Uid:").as_deref() != Some(&[uid; 4])
        || ids("Gid:").as_deref() != Some(&[gid; 4])
        || !ids("Groups:").is_some_and(|ids| ids.iter().all(|v| permitted_group(*v, allowed)))
    {
        return Err("商店版禁止变更身份、自选账户或附加特权组".into());
    }
    for name in ["CapInh:", "CapPrm:", "CapEff:", "CapAmb:"] {
        if tokens(name).and_then(|mut it| u64::from_str_radix(it.next()?, 16).ok()) != Some(0) {
            return Err("商店版不接受附加 Linux capabilities".into());
        }
    }
    Ok(())
}

/// Run before threads, socket bind, shared-state reads, and internal subcommands.
pub fn harden() -> Result<(), String> {
    if unsafe { libc::geteuid() } == 0 {
        return Err("商店版拒绝 root；请使用 fnOS 应用专用账户".into());
    }
    for (option, value) in [(libc::PR_SET_NO_NEW_PRIVS, 1), (libc::PR_SET_DUMPABLE, 0)] {
        if unsafe { libc::prctl(option, value, 0, 0, 0) } != 0 {
            return Err(format!("无法锁定应用权限：{}", io::Error::last_os_error()));
        }
    }
    Ok(())
}

/// Local clients under the app UID can open its 0600 socket, but must never
/// be permitted to act as the fnOS gateway by supplying its HTTP headers.
pub struct Gateway(pub tokio::net::UnixListener);
impl axum::serve::Listener for Gateway {
    type Io = tokio::net::UnixStream;
    type Addr = tokio::net::unix::SocketAddr;
    async fn accept(&mut self) -> (Self::Io, Self::Addr) {
        loop {
            let (stream, addr) = axum::serve::Listener::accept(&mut self.0).await;
            if stream.peer_cred().is_ok_and(|c| c.uid() == 0) {
                return (stream, addr);
            }
            // Drop without reading headers. Keep log volume independent of rejected attempts.
        }
    }
    fn local_addr(&self) -> io::Result<Self::Addr> {
        self.0.local_addr()
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn identity_is_single_unprivileged_group_without_caps() {
        let ok = "Uid: 882 882 882 882\nGid: 883 883 883 883\nGroups: 883\nCapInh: 0\nCapPrm: 0\nCapEff: 0\nCapAmb: 0\n";
        assert!(validate_status(ok, 882, 883, &[Some(883)]).is_ok());
        for bad in [
            ok.replace("Groups: 883", "Groups: 883 0"),
            ok.replace("CapInh: 0", "CapInh: 1"),
            ok.replace("882 882 882 882", "882 882 0 882"),
            ok.replace("CapAmb:", "Missing:"),
        ] {
            assert!(validate_status(&bad, 882, 883, &[Some(883)]).is_err());
        }
    }

    #[test]
    fn fnos_native_process_uses_only_edition_group() {
        let status = "Uid: 999 999 999 999\nGid: 991 991 991 991\nGroups: 991\nCapInh: 0000000000000000\nCapPrm: 0\nCapEff: 0\nCapAmb: 0\n";
        let allowed = [Some(991)];
        assert!(validate_status(status, 999, 991, &allowed).is_ok());
        // A valid passwd primary group (901 AppUsers) is metadata only.
        assert!(permitted_group(901, &[Some(991), Some(901)]));
        let shared_primary = status.replace("991 991 991 991", "901 901 901 901");
        assert!(validate_status(&shared_primary, 999, 901, &allowed).is_err());
        for extra in [0, 27, 901, 998, 65534, u32::MAX] {
            let invalid = status.replace("Groups: 991", &format!("Groups: 991 {extra}"));
            assert!(validate_status(&invalid, 999, 991, &allowed).is_err());
        }
        assert!(validate_status(status, 0, 991, &allowed).is_err());
        assert!(validate_status(
            &status.replace("991 991 991 991", "991 0 991 991"),
            999,
            991,
            &allowed
        )
        .is_err());
        assert!(validate_status(
            &status.replace("CapPrm: 0", "CapPrm: 10"),
            999,
            991,
            &allowed
        )
        .is_err());
        assert!(!permitted_group(0, &[Some(0)]));
        assert!(!permitted_group(65534, &[Some(65534)]));
    }
}

/// Linux Landlock filesystem ABI v3 added TRUNCATE. Older ABIs do not enforce
/// this application's write contract. See kernel docs/userspace-api/landlock.
pub fn check_kernel() -> Result<(), String> {
    let abi = unsafe {
        libc::syscall(
            libc::SYS_landlock_create_ruleset,
            std::ptr::null::<u8>(),
            0usize,
            1u32,
        )
    };
    if abi < 3 {
        return Err(
            "此内核未启用 Landlock ABI 3+，商店版无法安全开放终端；不回退到无限制 Shell".into(),
        );
    }
    Ok(())
}

/// Apply to the freshly exec'd PTY child only, never to the fnOS supervisor.
/// Handles file writes, truncation, rename and directory entry creation/deletion;
/// Landlock is not a container, and metadata/read/signal operations are not all
/// mediated by these rules. No promises of isolation from all same-UID code.
pub fn restrict_terminal(home: &Path) -> Result<(), String> {
    use std::{
        fs::OpenOptions,
        os::{
            fd::{AsRawFd, FromRawFd, OwnedFd},
            unix::fs::OpenOptionsExt,
        },
    };
    #[repr(C)]
    struct Ruleset {
        access: u64,
    }
    #[repr(C, packed)]
    struct Beneath {
        access: u64,
        parent: i32,
    }
    const WRITE: u64 = 1 << 1;
    const TRUNCATE: u64 = 1 << 14;
    // See linux/landlock.h: remove, make, REFER and TRUNCATE (bits 4..=14).
    const MUTATE: u64 = WRITE | (((1 << 15) - 1) & !((1 << 4) - 1));
    check_kernel()?;
    let err = |e: io::Error| format!("应用终端文件写入隔离失败：{e}");
    let fd = unsafe {
        libc::syscall(
            libc::SYS_landlock_create_ruleset,
            &Ruleset { access: MUTATE },
            8usize,
            0u32,
        )
    };
    if fd < 0 {
        return Err(err(io::Error::last_os_error()));
    }
    let fd = unsafe { OwnedFd::from_raw_fd(fd as i32) };
    let allow = |path: &Path, access| -> Result<(), String> {
        let dir = OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_PATH | libc::O_CLOEXEC | libc::O_NOFOLLOW)
            .open(path)
            .map_err(err)?;
        let rule = Beneath {
            access,
            parent: dir.as_raw_fd(),
        };
        if unsafe {
            libc::syscall(
                libc::SYS_landlock_add_rule,
                fd.as_raw_fd(),
                1u32,
                &rule,
                0u32,
            )
        } < 0
        {
            return Err(err(io::Error::last_os_error()));
        }
        Ok(())
    };
    allow(home, MUTATE & !(1 << 6 | 1 << 11))?; // no creation of char/block devices
    for path in ["/dev/null", "/dev/tty"] {
        allow(Path::new(path), WRITE | TRUNCATE)?;
    }
    // The slave PTY is already connected on fd 0/1/2. No global writable /tmp,
    // no broad /proc exemptions, and no write access to the package's sockets.
    if unsafe { libc::syscall(libc::SYS_landlock_restrict_self, fd.as_raw_fd(), 0u32) } < 0 {
        return Err(err(io::Error::last_os_error()));
    }
    Ok(())
}

/// A single inherited readiness channel. The service never opens a caller-
/// supplied path, signals a PID, or hands its status channel down to a PTY.
pub fn ready_pipe() -> Result<std::fs::File, String> {
    use std::os::fd::FromRawFd;
    let fd = 3;
    let endpoint = std::fs::read_link("/proc/self/fd/3").map_err(|_| "缺少应用启动通知管道")?;
    let pipe = endpoint
        .to_str()
        .and_then(|s| s.strip_prefix("pipe:["))
        .and_then(|s| s.strip_suffix(']'))
        .and_then(|n| n.parse::<u64>().ok())
        .is_some();
    if !pipe || unsafe { libc::fcntl(fd, libc::F_GETFL) } & libc::O_ACCMODE != libc::O_WRONLY {
        return Err("应用启动通知只接受继承的匿名写管道 fd 3".into());
    }
    if unsafe { libc::fcntl(fd, libc::F_SETFD, libc::FD_CLOEXEC) } < 0 {
        return Err("不能保护应用启动通知管道".into());
    }
    Ok(unsafe { std::fs::File::from_raw_fd(fd) })
}
