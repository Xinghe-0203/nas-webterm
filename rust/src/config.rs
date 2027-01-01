//! 运行时配置：全部来自命令行参数，由 `cmd/main` 依据 fnOS 的 TRIM_* 变量注入。

use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::path::PathBuf;

// AI-ONLY-BEGIN ai-feature-const
/// 编译期是否带 AI 能力（普通版用 --no-default-features 编译，为 false）。
#[cfg(feature = "ai")]
pub const AI_FEATURE: bool = true;
// AI-ONLY-END ai-feature-const
/// 普通版：AI 代码根本不进二进制。
#[cfg(not(feature = "ai"))]
pub const AI_FEATURE: bool = false;

pub fn profile() -> &'static str { if cfg!(feature = "store") { "store" } else { "manual" } }
pub fn ai_policy() -> &'static str { if cfg!(feature = "store") { "readOnly" } else { "configurable" } }

#[derive(Debug, Clone)]
pub struct Config {
    #[cfg(feature = "store")]
    pub store_home: Option<PathBuf>,
    /// unix socket 路径（fnOS 统一网关约定为 ${TRIM_APPDEST}/app.sock）
    pub socket: PathBuf,
    /// 前端静态资源目录（${TRIM_APPDEST}/ui）
    pub ui_dir: PathBuf,
    /// 网关前缀，例如 /app/nas-webterm
    pub gateway_prefix: String,
    pub app_name: String,
    pub display_name: String,
    pub version: String,

    pub terminal_identity: Option<crate::account::Identity>,
    /// 默认交互式 shell
    pub shell: String,
    /// 默认工作目录
    pub cwd: String,
    /// 新建会话时自动键入的命令（可为空）
    pub startup_command: String,

    /// 无客户端连接时保留会话的时长（分钟），0 = 永不按时间回收
    pub idle_minutes: u64,
    /// 同时存活的最大会话数；达到上限后拒绝新建，不会杀掉旧会话
    pub max_sessions: usize,

    /// socket 权限位（八进制字符串）
    pub socket_mode: u32,
    /// socket 属组 gid
    pub socket_gid: Option<u32>,

    /// 开发模式：监听 TCP 而不是 unix socket
    pub dev_addr: Option<SocketAddr>,

    /// 日志文件（追加写 + 自动轮转）
    pub log_file: Option<PathBuf>,
    /// 日志文件轮转阈值（字节），0 = 用默认值
    pub log_max_bytes: u64,

    /// 是否要求管理员身份（网关注入 X-Trim-Isadmin）
    pub require_admin: bool,

    /// 普通版：不加载、不注册任何 AI 相关能力（分版构建时由 cmd/main 传入）
    pub no_ai: bool,

    // AI-ONLY-BEGIN ai-config-field
    /// AI 助手配置文件路径（JSON）。为空时只在内存里保存，重启即丢。
    pub ai_config: Option<PathBuf>,
    // AI-ONLY-END ai-config-field
}

impl Default for Config {
    fn default() -> Self {
        Self {
            #[cfg(feature = "store")]
            store_home: None,
            socket: PathBuf::from("/tmp/nas-webterm.sock"),
            ui_dir: PathBuf::from("./ui"),
            gateway_prefix: "/app/nas-webterm".to_string(),
            app_name: "nas-webterm".to_string(),
            display_name: "Web 终端".to_string(),
            version: env!("CARGO_PKG_VERSION").to_string(),
            terminal_identity: None,
            shell: "/bin/bash".to_string(),
            cwd: "/root".to_string(),
            startup_command: String::new(),
            // 0 = 永不按时间回收，终端可以连开几天
            idle_minutes: 0,
            max_sessions: 32,
            socket_mode: 0o600,
            socket_gid: None,
            dev_addr: None,
            log_file: None,
            log_max_bytes: 0,
            require_admin: true,
            no_ai: false,
            // AI-ONLY-BEGIN ai-config-default
            ai_config: None,
            // AI-ONLY-END ai-config-default
        }
    }
}

impl Config {
    /// 本次「安装实例」的唯一标识，写进每个终端进程的环境变量。
    ///
    /// 用途有两个：
    ///   * 服务崩溃后重启时，据此清理上一次运行残留的孤儿 shell；
    ///   * 避免误杀**另一个实例**（例如同一台机器上同时装了普通版和 AI 版，
    ///     或者开发时 `tools/dev.sh` 起的调试服务和线上服务并存）。
    ///
    /// 取值 = 应用名 + socket 路径（开发模式用监听地址），同一个安装每次启动都一致。
    pub fn instance_tag(&self) -> String {
        if let Some(addr) = self.dev_addr {
            return format!("{}|dev:{}", self.app_name, addr);
        }
        format!("{}|{}", self.app_name, self.socket.display())
    }

    /// 解析命令行参数。未知参数一律报错，避免拼写错误被静默忽略。
    pub fn parse(args: &[String]) -> Result<Self, String> {
        let mut cfg = Config::default();
        let (mut dev_host, mut dev_port) = (None, None);
        #[cfg(feature = "store")]
        let mut ready_fd = false;
        let mut i = 0;
        while i < args.len() {
            let key = args[i].as_str();
            let mut value = || -> Result<String, String> {
                i += 1;
                args.get(i)
                    .cloned()
                    .ok_or_else(|| format!("参数 {} 缺少取值", key))
            };
            match key {
                "--socket" => cfg.socket = PathBuf::from(value()?),
                "--ui-dir" => cfg.ui_dir = PathBuf::from(value()?),
                "--gateway-prefix" => cfg.gateway_prefix = value()?,
                "--app-name" => cfg.app_name = value()?,
                "--display-name" => cfg.display_name = value()?,
                "--version" => cfg.version = value()?,
                #[cfg(feature = "store")]
                "--store-home" => cfg.store_home = Some(PathBuf::from(value()?)),
                #[cfg(feature = "store")]
                "--store-ready-fd" => {
                    if value()? != "3" || ready_fd { return Err("商店版启动通知必须是唯一的 fd 3".into()); }
                    ready_fd = true;
                },
                #[cfg(feature = "store")]
                "--terminal-identity" => return Err("商店版不允许指定终端账户".into()),
                #[cfg(not(feature = "store"))]
                "--terminal-identity" => cfg.terminal_identity = Some(crate::account::Identity::resolve(&value()?)?),
                "--shell" => cfg.shell = value()?,
                "--cwd" => cfg.cwd = value()?,
                "--startup-command" => cfg.startup_command = value()?,
                "--idle-minutes" => {
                    cfg.idle_minutes = value()?
                        .parse()
                        .map_err(|_| "--idle-minutes 需要非负整数".to_string())?
                }
                "--max-sessions" => {
                    cfg.max_sessions = value()?
                        .parse()
                        .map_err(|_| "--max-sessions 需要正整数".to_string())?
                }
                "--socket-mode" => {
                    let raw = value()?;
                    cfg.socket_mode = u32::from_str_radix(raw.trim_start_matches("0o"), 8)
                        .map_err(|_| "--socket-mode 需要八进制数字".to_string())?;
                }
                "--socket-gid" => {
                    cfg.socket_gid = Some(
                        value()?
                            .parse()
                            .map_err(|_| "--socket-gid 需要数字".to_string())?,
                    );
                }
                "--host" => dev_host = Some(value()?),
                "--port" => {
                    dev_port = Some(
                        value()?
                            .parse()
                            .map_err(|_| "--port 需要数字".to_string())?,
                    )
                }
                "--log-file" => cfg.log_file = Some(PathBuf::from(value()?)),
                "--log-max-bytes" => {
                    cfg.log_max_bytes = value()?
                        .parse()
                        .map_err(|_| "--log-max-bytes 需要非负整数".to_string())?
                }
                "--no-ai" => cfg.no_ai = true,
                "--require-admin" => {
                    cfg.require_admin = parse_bool(&value()?)
                        .ok_or_else(|| "--require-admin 需要 true/false".to_string())?
                }
                // AI-ONLY-BEGIN ai-config-arg
                "--ai-config" => {
                    if cfg!(feature = "store") { return Err("商店版不接受磁盘 AI 设置".into()); }
                    cfg.ai_config = Some(PathBuf::from(value()?));
                },
                // AI-ONLY-END ai-config-arg
                "--help" | "-h" => {
                    return Err(usage().to_string());
                }
                other => return Err(format!("未知参数: {}", other)),
            }
            i += 1;
        }
        if cfg.socket_mode & !0o770 != 0 {
            return Err("--socket-mode 不允许特殊权限或向其他用户开放；建议 600 或 660".into());
        }
        if cfg.socket_gid == Some(u32::MAX) {
            return Err("--socket-gid 不能使用保留值".into());
        }
        // 先解析模式再构建服务：无效 TCP 参数绝不能退回生产 Unix socket。
        cfg.dev_addr = match (dev_host, dev_port) {
            (None, None) => None,
            (Some(_), None) => return Err("--host 必须与 --port 一起指定".into()),
            (host, Some(port)) => {
                let host = host.as_deref().unwrap_or("127.0.0.1");
                let ip = if host.eq_ignore_ascii_case("localhost") {
                    IpAddr::V4(Ipv4Addr::LOCALHOST)
                } else {
                    host.strip_prefix('[').and_then(|s| s.strip_suffix(']')).unwrap_or(host)
                        .parse::<IpAddr>().map_err(|_| "--host 需要回环 IP 或 localhost".to_string())?
                };
                if !ip.is_loopback() || port == 0 {
                    return Err("开发服务仅支持回环地址和非零端口".into());
                }
                Some(SocketAddr::new(ip, port))
            }
        };
        #[cfg(feature = "store")]
        {
            if cfg.app_name != crate::store::name() || !(cfg.shell == "/bin/bash" || cfg.shell == "@login") {
                return Err("商店版仅支持本应用身份和内置系统 Shell".into());
            }
            if !ready_fd { return Err("商店版须由应用生命周期传入 --store-ready-fd 3".into()); }
            let home = cfg.store_home.as_deref().ok_or("商店版必须指定 --store-home")?;
            let id = crate::store::identity(home)?;
            if args.iter().any(|a| a == "--cwd") && !(cfg.cwd == "~" || cfg.cwd == id.home) {
                return Err("商店版的初始工作目录必须为应用专用主目录".into());
            }
            let home = std::path::Path::new(&id.home);
            for entry in [cfg.socket.parent(), Some(cfg.ui_dir.as_path()), cfg.log_file.as_deref().and_then(std::path::Path::parent)] {
                if let Some(entry) = entry {
                    let real = entry.canonicalize().map_err(|_| "应用服务目录无法验证")?;
                    if real.starts_with(home) { return Err("应用服务目录不能位于终端可写工作目录内".into()); }
                }
            }
            if std::env::current_exe().map_err(|_| "无法验证应用可执行路径")?.starts_with(home) {
                return Err("服务程序不能位于终端可写工作目录内".into());
            }
            crate::store::check_kernel()?;
            cfg.cwd = id.home.clone();
            cfg.shell = id.login_shell.clone();
            cfg.terminal_identity = Some(id);
        }
        if let Some(id) = &cfg.terminal_identity {
            if !cfg.require_admin || cfg.socket_mode != 0o600 || cfg.socket_gid.is_some() || cfg.dev_addr.is_some() {
                return Err("已选终端账户时只允许管理员网关和私有 0600 Unix socket".into());
            }
            if cfg.cwd == "~" || cfg.cwd.is_empty() { cfg.cwd = id.home.clone(); }
            if cfg.shell == "@login" || cfg.shell.is_empty() { cfg.shell = id.login_shell.clone(); }
            if !std::path::Path::new(&cfg.cwd).is_absolute() || !std::path::Path::new(&cfg.shell).is_absolute() ||
                (id.uid == 0 && !crate::account::trusted_root_shell(std::path::Path::new(&cfg.shell))) {
                return Err("终端目录须为绝对路径，root Shell 还须位于受信任的系统可执行目录".into());
            }
        }
        // 归一化：去掉末尾斜杠，便于做前缀剥离
        while cfg.gateway_prefix.len() > 1 && cfg.gateway_prefix.ends_with('/') {
            cfg.gateway_prefix.pop();
        }
        if cfg.max_sessions == 0 {
            cfg.max_sessions = 1;
        }
        Ok(cfg)
    }
}

fn parse_bool(raw: &str) -> Option<bool> {
    match raw.trim().to_ascii_lowercase().as_str() {
        "1" | "true" | "yes" | "on" => Some(true),
        "0" | "false" | "no" | "off" => Some(false),
        _ => None,
    }
}

pub fn usage() -> &'static str {
    if cfg!(feature = "store") { return "Nas终端（商店版）：由飞牛应用中心以专用应用账号启动。仅限管理员网关、私有 Unix 套接字；不支持 root、自选终端账号或开发 TCP。"; }
    "nas-webterm <options>\n\
     \n\
     --socket <path>            unix socket 监听路径\n\
     --ui-dir <path>            前端静态资源目录\n\
     --gateway-prefix <prefix>  网关前缀，例如 /app/nas-webterm\n\
     --app-name <name>          应用名\n\
     --display-name <name>      显示名\n\
     --version <ver>            版本号\n\
     --terminal-identity <name:uid> 安装管理员固定的终端执行身份\n\
     --shell <path>             默认 shell\n\
     --cwd <path>               默认工作目录\n\
     --startup-command <cmd>    新会话自动键入的命令\n\
     --idle-minutes <n>         会话空闲保留分钟数（0 = 永不回收）\n\
     --max-sessions <n>         最大并发会话数\n\
     --socket-mode <oct>        socket 权限（八进制，默认 600）\n\
     --socket-gid <gid>         socket 属组\n\
     --host <h> --port <p>      开发模式：仅监听本机回环 TCP\n\
     --log-file <path>          日志文件（追加写，超限自动轮转）\n\
     --log-max-bytes <n>        日志轮转阈值（字节，默认 8MB）\n\
     --require-admin <bool>     是否要求管理员身份（默认 true）\n\
     // AI-ONLY-BEGIN ai-config-help
     --ai-config <path>         AI 助手配置文件（JSON，含 API Key）\n\
     // AI-ONLY-END ai-config-help
"
}


#[cfg(all(test,not(feature = "store")))]
mod tests {
    use super::*;
    fn cfg(args: &[&str]) -> Result<Config, String> {
        Config::parse(&args.iter().map(|s| (*s).into()).collect::<Vec<_>>())
    }
    #[test]
    fn dev_mode_rejects_invalid_tcp_options_instead_of_falling_back_to_socket() {
        for args in [&["--host", "localhost"][..], &["--host", "not-an-ip", "--port", "8080"],
                     &["--host", "0.0.0.0", "--port", "8080"], &["--port", "0"]] {
            assert!(cfg(args).is_err());
        }
        assert!(cfg(&[]).unwrap().dev_addr.is_none());
    }
    #[test]
    fn gateway_socket_permissions_preserve_private_and_group_access() {
        for mode in ["600", "660"] {
            assert!(cfg(&["--socket-mode", mode]).is_ok());
        }
        for mode in ["666", "777", "4600"] {
            assert!(cfg(&["--socket-mode", mode]).is_err());
        }
        assert!(cfg(&["--socket-gid", "4294967295"]).is_err());
    }
    #[test]
    fn dev_mode_normalizes_loopback_addresses_and_instance_tags() {
        for (host, want) in [("localhost", "127.0.0.1:8080"), ("127.0.0.1", "127.0.0.1:8080"),
                             ("::1", "[::1]:8080"), ("[::1]", "[::1]:8080")] {
            let cfg = cfg(&["--port", "8080", "--host", host]).unwrap();
            assert_eq!(cfg.dev_addr.unwrap().to_string(), want);
            assert_eq!(cfg.instance_tag(), format!("nas-webterm|dev:{want}"));
        }
    }
}
