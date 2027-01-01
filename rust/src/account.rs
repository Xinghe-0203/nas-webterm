//! Installer-selected terminal identity. Only the trusted package lifecycle may
//! select it; browser requests never carry an account. The helper is the same
//! unprivileged-by-default executable, NOT setuid and NOT a Web/API endpoint.
use std::{
    ffi::{CStr, CString},
    io,
    os::unix::process::CommandExt,
    path::Path,
    process::Command,
};

#[derive(Debug, Clone)]
pub struct Identity {
    pub name: String,
    pub uid: u32,
    gid: u32,
    pub home: String,
    pub login_shell: String,
}

// Match the installer: leading digits are valid in names, but a pure
// decimal string is ambiguous with a UID in name-service tools.
fn valid_account_name(name: &str) -> bool {
    name.len() <= 64
        && name
            .as_bytes()
            .first()
            .is_some_and(|c| c.is_ascii_alphanumeric() || *c == b'_')
        && name
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || b"._-".contains(&c))
        && !name.bytes().all(|c| c.is_ascii_digit())
}

impl Identity {
    pub fn resolve(spec: &str) -> Result<Self, String> {
        let (name, uid_text) = spec
            .split_once(':')
            .ok_or("终端身份必须同时包含用户名与 UID")?;
        if !valid_account_name(name) {
            return Err("终端用户名无效".into());
        }
        let uid: u32 = uid_text.parse().map_err(|_| "终端 UID 无效")?;
        if uid_text != uid.to_string()
            || (name == "root") != (uid == 0)
            || uid == u32::MAX
            || uid == 65534
            || (uid != 0 && uid < 1000)
        {
            return Err("不允许将系统账号、匿名账号或 UID 0 别名作为普通终端账号".into());
        }
        let cname = CString::new(name).unwrap();
        let mut buf = vec![0u8; 4096];
        loop {
            let mut pw = std::mem::MaybeUninit::<libc::passwd>::uninit();
            let mut result = std::ptr::null_mut();
            let rc = unsafe {
                libc::getpwnam_r(
                    cname.as_ptr(),
                    pw.as_mut_ptr(),
                    buf.as_mut_ptr().cast(),
                    buf.len(),
                    &mut result,
                )
            };
            if rc == libc::ERANGE && buf.len() < 1024 * 1024 {
                buf.resize(buf.len() * 2, 0);
                continue;
            }
            if rc != 0 || result.is_null() {
                return Err("无法解析已选择的系统账户，请在应用设置中重新选择".into());
            }
            let pw = unsafe { pw.assume_init() };
            let field = |p: *const libc::c_char| -> Result<String, String> {
                if p.is_null() {
                    return Err("系统用户记录不完整".into());
                }
                unsafe { CStr::from_ptr(p) }
                    .to_str()
                    .map(str::to_owned)
                    .map_err(|_| "系统用户记录不是 UTF-8".into())
            };
            if pw.pw_uid != uid || field(pw.pw_name)? != name || (uid != 0 && pw.pw_gid == 0) {
                return Err("用户名 / 固定 UID 与当前系统记录不符，已拒绝启动终端".into());
            }
            let home = field(pw.pw_dir)?;
            let login_shell = field(pw.pw_shell)?;
            if !home.starts_with('/')
                || !login_shell.starts_with('/')
                || matches!(
                    login_shell.rsplit('/').next(),
                    Some("false" | "nologin" | "true" | "")
                )
            {
                return Err("该账户没有可用的登录 Shell 或绝对主目录".into());
            }
            let euid = unsafe { libc::geteuid() };
            if euid != 0 && (uid != euid || pw.pw_gid != unsafe { libc::getegid() }) {
                return Err("服务没有权限切换到指定账户，绝不改用其他账户".into());
            }
            return Ok(Self {
                name: name.into(),
                uid,
                gid: pw.pw_gid,
                home,
                login_shell,
            });
        }
    }
    pub fn spec(&self) -> String {
        format!("{}:{}", self.name, self.uid)
    }
    // AI-ONLY-BEGIN account-rcfile-owner
    #[cfg(feature = "ai")]
    pub fn assign_rcfile(&self, file: &std::fs::File) -> io::Result<()> {
        use std::os::fd::AsRawFd;
        if unsafe { libc::geteuid() } == 0 {
            cvt(unsafe { libc::fchown(file.as_raw_fd(), self.uid, self.gid) })?;
        }
        Ok(())
    }
    // AI-ONLY-END account-rcfile-owner
}
fn cvt(rc: i32) -> io::Result<()> {
    if rc < 0 {
        Err(io::Error::last_os_error())
    } else {
        Ok(())
    }
}

// Linux capability ABI v3 uses two 32-bit words. Clear all effective,
// permitted and inheritable capabilities; lowering permitted/inheritable also
// drops any ambient capability that was not cleared by the UID transition.
fn clear_capabilities() -> io::Result<()> {
    #[repr(C)]
    struct Header {
        version: u32,
        pid: i32,
    }
    #[repr(C)]
    #[derive(Clone, Copy)]
    struct Data {
        effective: u32,
        permitted: u32,
        inheritable: u32,
    }
    let mut header = Header {
        version: 0x20080522,
        pid: 0,
    };
    let empty = Data {
        effective: 0,
        permitted: 0,
        inheritable: 0,
    };
    let mut current = [empty; 2];
    cvt(unsafe { libc::syscall(libc::SYS_capget, &mut header, current.as_mut_ptr()) } as i32)?;
    if current
        .iter()
        .any(|c| c.effective != 0 || c.permitted != 0 || c.inheritable != 0)
    {
        let cleared = [empty; 2];
        cvt(unsafe { libc::syscall(libc::SYS_capset, &header, cleared.as_ptr()) } as i32)?;
    }
    Ok(())
}

/// Never execute an ordinary-account-controlled binary when root is selected.
/// Symlinks in system directories (like /bin → /usr/bin) are allowed, but
/// both the lexical path and resolved target must have trusted ancestors.
pub fn trusted_root_shell(shell: &Path) -> bool {
    use std::os::unix::fs::MetadataExt;
    fn trusted(path: &Path) -> bool {
        path.ancestors().all(|p| {
            p.symlink_metadata().is_ok_and(|m| {
                m.uid() == 0 && (m.file_type().is_symlink() || m.mode() & 0o022 == 0)
            })
        })
    }
    shell.is_absolute()
        && !shell.components().any(|c| c == std::path::Component::ParentDir)
        && shell.is_file() && trusted(shell)
        && shell.canonicalize().is_ok_and(|p| trusted(&p))
        // Restrict execution to administrator-owned system executable directories;
        // this also rules out user-selected scripts from application data trees.
        && ["/bin", "/usr/bin", "/usr/local/bin", "/sbin", "/usr/sbin", "/usr/local/sbin"]
            .iter().any(|d| shell.parent() == Some(Path::new(d)))
}

/// Enter the target identity BEFORE opening a user-specified working directory,
/// reading an rcfile, or executing the shell. No parent permission changes: this
/// is an already-exec'd single-thread child attached to a fresh PTY.
pub fn launch(args: &[String]) -> Result<(), String> {
    if args.len() < 3 {
        return Err("内部终端启动参数不完整".into());
    }
    let id = Identity::resolve(&args[0])?;
    let login_home = args[1] == "~";
    let cwd = if login_home { Path::new(&id.home) } else { Path::new(&args[1]) };
    let shell = Path::new(&args[2]);
    if !cwd.is_absolute() || !shell.is_absolute() || (id.uid == 0 && !trusted_root_shell(shell)) {
        return Err("终端目录或 Shell 路径不符合账户安全策略".into());
    }
    if unsafe { libc::isatty(0) } != 1 {
        return Err("内部启动器仅接受真实 PTY".into());
    }
    let real = unsafe { libc::getuid() };
    let effective = unsafe { libc::geteuid() };
    if real != effective {
        return Err("不支持 setuid 可执行文件".into());
    }
    if id.uid != 0 {
        let err = |e: io::Error| format!("无法安全切换终端身份，已终止：{e}");
        if effective == 0 {
            let cname = CString::new(id.name.as_bytes()).unwrap();
            // Assign the PTY slave to the selected user (never chown a path).
            let mut fs = std::mem::MaybeUninit::<libc::statfs>::uninit();
            cvt(unsafe { libc::fstatfs(0, fs.as_mut_ptr()) }).map_err(err)?;
            if unsafe { fs.assume_init() }.f_type != libc::DEVPTS_SUPER_MAGIC {
                return Err("拒绝修改非 devpts 设备".into());
            }
            cvt(unsafe { libc::fchown(0, id.uid, id.gid) }).map_err(err)?;
            cvt(unsafe { libc::fchmod(0, 0o600) }).map_err(err)?;
            cvt(unsafe { libc::initgroups(cname.as_ptr(), id.gid) }).map_err(err)?;
            cvt(unsafe { libc::setresgid(id.gid, id.gid, id.gid) }).map_err(err)?;
            cvt(unsafe { libc::setresuid(id.uid, id.uid, id.uid) }).map_err(err)?;
        }
        cvt(unsafe { libc::prctl(libc::PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) }).map_err(err)?;
        clear_capabilities().map_err(err)?;
        let mut u = [0; 3];
        let mut g = [0; 3];
        cvt(unsafe { libc::getresuid(&mut u[0], &mut u[1], &mut u[2]) }).map_err(err)?;
        cvt(unsafe { libc::getresgid(&mut g[0], &mut g[1], &mut g[2]) }).map_err(err)?;
        if u != [id.uid; 3] || g != [id.gid; 3] {
            return Err("登录进程的实际身份与配置不符".into());
        }
    }
    // Only after switching to the selected identity, try its requested cwd.
    // Some fnOS login accounts have a passwd home that has never been created.
    // Never create it as root or ignore an explicitly configured absolute path.
    let actual_cwd = match std::env::set_current_dir(cwd) {
        Ok(()) => cwd,
        Err(e) if login_home && id.uid != 0 && unavailable_login_home(&e) => {
            let fallback = Path::new("/");
            std::env::set_current_dir(fallback)
                .map_err(|fallback_err| format!("无法进入普通账户的主目录或备用目录 /：{fallback_err}"))?;
            eprintln!("nas-webterm: 所选普通账户的主目录不存在或无法进入，本次终端从 / 开始。HOME 保持系统账户设置，请在应用设置中指定有效目录。");
            fallback
        }
        Err(e) => return Err(format!("所选账号无法进入起始目录：{e}；请在应用设置中指定该账户可进入的绝对路径")),
    };
    let mut cmd = Command::new(shell);
    cmd.args(&args[3..])
        .env("HOME", &id.home)
        .env("USER", &id.name)
        .env("LOGNAME", &id.name)
        .env("SHELL", shell.as_os_str())
        .env("PWD", actual_cwd.as_os_str());
    Err(format!("所选账号无法启动 Shell：{}", cmd.exec()))
}

// Only missing/inaccessible home is recoverable. Unexpected I/O or resource
// failures still fail closed rather than hiding a broken storage mount.
fn unavailable_login_home(error: &io::Error) -> bool {
    matches!(error.raw_os_error(), Some(libc::ENOENT | libc::ENOTDIR | libc::EACCES | libc::EPERM))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn login_home_fallback_only_covers_unavailable_path() {
        for code in [libc::ENOENT, libc::ENOTDIR, libc::EACCES, libc::EPERM] {
            assert!(unavailable_login_home(&io::Error::from_raw_os_error(code)));
        }
        for code in [libc::EIO, libc::ENOMEM, libc::EMFILE, libc::ELOOP] {
            assert!(!unavailable_login_home(&io::Error::from_raw_os_error(code)));
        }
    }
    #[test]
    fn name_grammar_matches_the_installer() {
        for s in ["9nas", "01-home", "nwt", "_account"] {
            assert!(valid_account_name(s), "{s:?}");
        }
        for s in [
            "", "1000", "-flag", ".hidden", "a:b", "a b", "a/b", "9\nname",
        ] {
            assert!(!valid_account_name(s), "{s:?}");
        }
    }
    #[test]
    fn reject_ambiguous_or_system_accounts() {
        for s in [
            "",
            "root:1000",
            "notroot:0",
            "daemon:1",
            "nobody:65534",
            "root:4294967295",
            "no-user",
            "-q:1001",
            "0:0",
            "1000:1000",
            ".nas:1000",
            "name\nroot:1000",
            "name:7:8",
        ] {
            assert!(Identity::resolve(s).is_err(), "{s:?}");
        }
        // Positive root ownership is exercised on an actual privileged CI runner;
        // a sandbox may map /bin/sh to a non-root UID, in which case refusal is correct.
        assert!(!trusted_root_shell(Path::new("../bin/sh")));
        assert!(!trusted_root_shell(Path::new("/tmp/sh")));
    }
}
