//! PTY 会话管理：一个会话 = 一个真实伪终端进程。
//!
//! 设计要点：
//! - 输出走「会话 → 每客户端一条有界队列」，慢客户端会被踢掉而不是拖垮服务端；
//! - 保留最近 1MB 输出用于断线重连后回放（也是 AI 终端上下文的来源），刷新页面不丢屏；
//! - 空闲会话按 TTL 回收，避免长期占用 root 进程；
//! - 结束会话时按「会话 id + 环境标记」清理整棵进程树，不留后台作业；
//! - 读线程用 poll 带超时，会话结束后即使还有进程占着 PTY 也能退出，不泄漏线程。

use memchr::{memchr, memchr2_iter, memrchr};
use portable_pty::{native_pty_system, CommandBuilder, MasterPty, PtySize};
use std::collections::HashMap;
use std::io::{Read, Write};
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use axum::body::Bytes;
use tokio::sync::{mpsc, oneshot, OwnedSemaphorePermit, Semaphore};

use crate::config::Config;
use crate::process_cleanup::{self, Process, Target};
use crate::proto;
use crate::replay_mouse::ReplayMouse;

/// 断线重连回放缓冲区上限
/// 回放缓冲区软上限（超出后尽量裁剪）
const REPLAY_CAP: usize = 1024 * 1024;
/// 回放缓冲区裁剪的滞后量。超过「软上限 + 滞后量」才裁剪一次，
/// 避免每读到 16KB 就 memmove 整个 1MB 缓冲区（高频输出时会被放大几十倍）。
const REPLAY_TRIM_SLACK: usize = 64 * 1024;
/// 回放缓冲区硬上限。处于备用屏幕时，为了保住「进入备用屏幕」那个起点，
/// 允许在软上限之上继续保留，直到硬上限。
const REPLAY_HARD_CAP: usize = 4 * 1024 * 1024;
/// 限制每个客户端等候发送的字节数和帧数。允许短时间出现很多小块，
/// 不会仅因 PTY 把几十 KiB 拆成几百帧就误断开正常客户端。
const CLIENT_QUEUE: usize = 4096;
const CLIENT_QUEUE_BYTES: usize = 4 * 1024 * 1024;
/// PTY 读取块大小
const READ_BUF: usize = 16 * 1024;
/// 读线程等待 PTY 可读的超时。超时只用于检查「会话是否已被结束」，
/// 有数据时 poll 会立刻返回，不影响吞吐；空闲时每个会话每秒最多醒一次。
const READ_POLL_MS: i32 = 1000;
/// Shell 已回收后给 PTY 最后一点时间排完输出；后台任务仍持有 slave 时也不会无限等待。
const EXIT_DRAIN_TIMEOUT: Duration = Duration::from_millis(300);
/// 从未被任何客户端连接过的会话，超过这个时长就回收。
///
/// 正常流程里会话一建好（WS upgrade 后）客户端马上就 attach，所以「从来没被
/// 连接过」只可能是异常情况：页面在握手瞬间被关掉、客户端进程被强杀、
/// 或者有人直接 POST /api/sessions 建了却没用。这类会话永远不会有人来认领，
/// 不清掉就会一直占着 root shell + 回放缓冲（默认不按空闲时间回收）。
const ORPHAN_GRACE: Duration = Duration::from_secs(5 * 60);
/// 会话进程树的环境标记：子孙进程即使 setsid 也能被找出来清掉。
const SESSION_ENV: &str = "NAS_WEBTERM_SESSION";
/// 应用名标记：服务重启时用来清理上一次运行留下的孤儿 shell。
const APP_ENV: &str = "NAS_WEBTERM_APP";
/// PTY 尺寸上下界：防止畸形请求把行列数设成几万，把 TUI 与内核终端缓冲拖垮。
pub const MAX_COLS: u16 = 1000;
pub const MAX_ROWS: u16 = 1000;
/// Contiguous retained bytes for snapshots/AI cursors, without shifting a full
/// 1 MiB tail on each 64 KiB eviction. Compact only when the next append needs
/// the discarded space, or discarded pages reach the 256 KiB resident-headroom
/// budget. This keeps many active sessions from touching a whole extra MiB each.
#[derive(Default)]
struct ReplayBuffer {
    bytes: Vec<u8>,
    start: usize,
}

impl std::ops::Deref for ReplayBuffer {
    type Target = [u8];
    fn deref(&self) -> &[u8] { &self.bytes[self.start..] }
}

impl ReplayBuffer {
    fn extend_from_slice(&mut self, data: &[u8]) {
        if self.start >= 4 * REPLAY_TRIM_SLACK
            || (self.start != 0 && self.bytes.capacity() - self.bytes.len() < data.len())
        {
            self.compact();
        }
        self.bytes.extend_from_slice(data);
    }

    fn discard(&mut self, count: usize) {
        debug_assert!(count <= self.len());
        self.start += count;
    }

    fn compact(&mut self) {
        let retained = self.len();
        self.bytes.copy_within(self.start.., 0);
        self.bytes.truncate(retained);
        self.start = 0;
    }

    fn shrink_to(&mut self, target: usize) {
        if self.bytes.capacity() > target {
            if self.start != 0 { self.compact(); }
            self.bytes.shrink_to(target);
        }
    }
}

/// 输入队列容量
const INPUT_QUEUE: usize = 1024;
/// Shared by all clients of one PTY; count both queued bytes and the active write.
const INPUT_QUEUE_BYTES: usize = 4 * 1024 * 1024;

struct QueuedInput {
    data: Vec<u8>,
    _budget: OwnedSemaphorePermit,
}

struct InputSlot<'a> {
    slot: mpsc::Permit<'a, QueuedInput>,
    budget: OwnedSemaphorePermit,
}

impl InputSlot<'_> {
    fn send(self, data: Vec<u8>) {
        debug_assert!(data.len() <= self.budget.num_permits());
        self.slot.send(QueuedInput { data, _budget: self.budget });
    }
}

/// Frame count bounds tiny keyboard events; byte budget bounds large pastes.
/// Acquiring either permit is cancellation-safe and shares a single deadline.
struct InputQueue {
    tx: mpsc::Sender<QueuedInput>,
    bytes: Arc<Semaphore>,
    capacity: usize,
}

impl InputQueue {
    fn new(frames: usize, capacity: usize) -> (Self, mpsc::Receiver<QueuedInput>) {
        let (tx, rx) = mpsc::channel(frames);
        (Self { tx, bytes: Arc::new(Semaphore::new(capacity)), capacity }, rx)
    }

    async fn reserve(&self, len: usize) -> Result<InputSlot<'_>, String> {
        if len > self.capacity {
            return Err("单次输入过大，请分段粘贴".into());
        }
        tokio::time::timeout(Duration::from_secs(2), async {
            let budget = self.bytes.clone().acquire_many_owned(len as u32).await
                .map_err(|_| "会话已结束".to_string())?;
            let slot = self.tx.reserve().await.map_err(|_| "会话已结束".to_string())?;
            Ok(InputSlot { slot, budget })
        }).await.map_err(|_| "终端输入阻塞：程序没有在读取输入".to_string())?
    }
}

pub const MANAGER_STOPPED: &str = "终端服务正在停止，未创建新会话";

/// 会话数超限错误的固定前缀。
///
/// HTTP 层靠它区分「容量满」和其它错误：容量满要给 429 + 明确文案，
/// 前端据此停止重连（否则会无限指数重试，终端永远 offline）。
pub const LIMIT_ERR_PREFIX: &str = "会话数已达上限";

/// 记录备用屏入口在整个 PTY 输出中的绝对偏移；裁剪回放不需要重写入口。
/// 复用已有的有界 VT 解析器，支持成组的 DECSET/DECRST、跨块 CSI 和 RIS。
#[derive(Default)]
struct AltScreenTracker {
    parser: vte::Parser<16>,
    modes: AltModes,
}

#[derive(Default)]
struct AltModes {
    escape_at: u64,
    entered_at: Option<u64>,
}

impl AltScreenTracker {
    fn feed(&mut self, mut data: &[u8], mut offset: u64) {
        // Split only at ESC, not every byte. This gives the VT callback a precise
        // sequence start without allocating or repeatedly rescanning the same tail.
        while !data.is_empty() {
            let from = usize::from(data[0] == 0x1b);
            if from == 1 {
                self.modes.escape_at = offset;
            }
            let end = memchr(0x1b, &data[from..])
                .map_or(data.len(), |i| i + from);
            self.parser.advance(&mut self.modes, &data[..end]);
            offset += end as u64;
            data = &data[end..];
        }
    }
}

impl vte::Perform for AltModes {
    fn csi_dispatch(&mut self, params: &vte::Params, intermediates: &[u8], ignore: bool, action: char) {
        if ignore || intermediates != b"?" || !matches!(action, 'h' | 'l') {
            return;
        }
        if params.iter().any(|p| matches!(p.first(), Some(47 | 1047 | 1049))) {
            if action == 'h' {
                self.entered_at.get_or_insert(self.escape_at);
            } else {
                self.entered_at = None;
            }
        }
    }

    fn esc_dispatch(&mut self, intermediates: &[u8], ignore: bool, byte: u8) {
        if !ignore && intermediates.is_empty() && byte == b'c' {
            self.entered_at = None; // RIS resets the terminal to the primary buffer.
        }
    }
}

/// 终端查询应答的等待窗口。
///
/// xterm.js 在解析到查询后几乎立即生成应答（毫秒级）；给 5 秒是照顾
/// 高延迟链路/浏览器卡顿。超过窗口的应答一律视为过期，不能再写进 PTY，
/// 否则程序已经退出、Shell 已经接管时就会把 rgb:... / 1;2c 当成输入。
const TERMINAL_QUERY_TTL: Duration = Duration::from_secs(5);
/// 单个会话最多保留多少条待应答查询（防止恶意程序刷屏撑爆内存）。
const MAX_PENDING_QUERIES: usize = 64;

/// 会触终端自动应答的查询类型。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum TerminalQueryKind {
    /// CSI c / CSI 0 c：主设备属性（xterm.js 回 `ESC[?1;2c`）
    Da1,
    /// CSI > c / CSI > 0 c：次设备属性（回 `ESC[>0;276;0c`）
    Da2,
    /// CSI 5 n：设备状态报告（回 `ESC[0n`）
    DsrStatus,
    /// CSI 6 n / CSI ? 6 n：光标位置报告（回 `ESC[row;colR` / `ESC[?row;colR`）
    DsrCursor { private: bool },
    /// CSI Ps $ p / CSI ? Ps $ p：DECRQM 模式查询（回 `ESC[?Ps;V$y`）
    DecRqm { ansi: bool, mode: u16 },
    /// CSI 18 t：字符尺寸窗口报告（回 `ESC[8;rows;colst`）
    WindowChars,
    /// CSI 14 t：像素尺寸窗口报告（回 `ESC[4;height;widtht`）
    WindowPixels,
    /// CSI 16 t：单元格像素尺寸报告（回 `ESC[6;height;widtht`）
    CellPixels,
    /// OSC 4 ; index ; ?：索引色查询
    Osc4(u16),
    /// OSC 10 ; ?：默认前景色
    Osc10,
    /// OSC 11 ; ?：默认背景色
    Osc11,
    /// OSC 12 ; ?：光标色
    Osc12,
}

impl TerminalQueryKind {
    fn label(self) -> String {
        match self {
            TerminalQueryKind::Da1 => "DA1".to_string(),
            TerminalQueryKind::Da2 => "DA2".to_string(),
            TerminalQueryKind::DsrStatus => "DSR-5".to_string(),
            TerminalQueryKind::DsrCursor { private } => {
                if private { "DECDSR-6".to_string() } else { "DSR-6".to_string() }
            }
            TerminalQueryKind::DecRqm { ansi, mode } => {
                format!("DECRQM-{}{}", if ansi { "ANSI-" } else { "DEC-" }, mode)
            }
            TerminalQueryKind::WindowChars => "CSI-18t".to_string(),
            TerminalQueryKind::WindowPixels => "CSI-14t".to_string(),
            TerminalQueryKind::CellPixels => "CSI-16t".to_string(),
            TerminalQueryKind::Osc4(i) => format!("OSC4[{i}]"),
            TerminalQueryKind::Osc10 => "OSC10".to_string(),
            TerminalQueryKind::Osc11 => "OSC11".to_string(),
            TerminalQueryKind::Osc12 => "OSC12".to_string(),
        }
    }
}

/// 查询发出时，谁有能力读取这个应答。
#[derive(Debug, Clone, PartialEq, Eq)]
enum QueryRecipient {
    /// 普通前台进程组：记录 pgid 与进程组组长的 /proc starttime，
    /// 防止进程退出后 pid/pgid 被复用导致误放行。
    Foreground { pgid: i32, start: u64 },
    /// 前台是 shell 本身，但 shell 下有同进程组的子进程（命令替换、
    /// 提示符主题工具等）——它们可能正是查询者。记录这些子进程身份，
    /// 只有至少一个还活着时才允许应答。
    ShellChildren {
        shell_pgid: i32,
        children: Vec<(u32, u64)>,
    },
}

/// 一条待匹配的终端查询。
#[derive(Debug, Clone)]
struct PendingTerminalQuery {
    kind: TerminalQueryKind,
    recipient: QueryRecipient,
    at: Instant,
}

/// PTY 输出流的轻量状态机：跨读块拼接 OSC / CSI 查询。
///
/// 只解析查询，不改变、不 buffer 终端输出本身；扫描失败也不会影响显示。
struct TerminalQueryScanner {
    state: ScanState,
    payload: Vec<u8>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ScanState {
    Ground,
    Esc,
    Csi,
    Osc,
    OscEsc,
}

impl TerminalQueryScanner {
    fn new() -> Self {
        Self {
            state: ScanState::Ground,
            payload: Vec::with_capacity(64),
        }
    }

    /// 喂一段 PTY 输出；每发现一个查询就回调一次。
    fn feed(&mut self, mut data: &[u8], mut on_query: impl FnMut(TerminalQueryKind)) {
        while let Some((&byte, tail)) = data.split_first() {
            // In Ground, no byte besides ESC can start a query. Skip runs of
            // printable output, but never skip a fragmented OSC/CSI payload.
            if self.state == ScanState::Ground && byte != 0x1b {
                let Some(at) = memchr(0x1b, tail) else { break };
                data = &tail[at + 1..];
                self.state = ScanState::Esc;
                continue;
            }
            data = tail;
            match self.state {
                ScanState::Ground => {
                    debug_assert_eq!(byte, 0x1b);
                    self.state = ScanState::Esc;
                }
                ScanState::Esc => match byte {
                    b'[' => {
                        self.payload.clear();
                        self.state = ScanState::Csi;
                    }
                    b']' => {
                        self.payload.clear();
                        self.state = ScanState::Osc;
                    }
                    0x1b => { /* 连续 ESC：保持 Esc 状态 */ }
                    _ => self.state = ScanState::Ground,
                },
                ScanState::Csi => {
                    if byte == 0x1b {
                        self.state = ScanState::Esc;
                        self.payload.clear();
                    } else if (0x40..=0x7e).contains(&byte) {
                        // final byte：查我们关心的几类终端查询
                        if let Some(kind) = parse_csi_query(&self.payload, byte) {
                            on_query(kind);
                        }
                        self.state = ScanState::Ground;
                        self.payload.clear();
                    } else if self.payload.len() < 64 {
                        self.payload.push(byte);
                    } else {
                        // 超长 CSI：不可能是我们关心的查询，丢弃并回到地面状态
                        self.state = ScanState::Ground;
                        self.payload.clear();
                    }
                }
                ScanState::Osc => match byte {
                    0x07 => {
                        let mut payload = std::mem::take(&mut self.payload);
                        parse_osc_query(&payload, &mut on_query);
                        payload.clear();
                        self.payload = payload;
                        self.state = ScanState::Ground;
                    }
                    0x1b => self.state = ScanState::OscEsc,
                    _ => {
                        if self.payload.len() < 512 {
                            self.payload.push(byte);
                        }
                    }
                },
                ScanState::OscEsc => match byte {
                    b'\\' => {
                        let mut payload = std::mem::take(&mut self.payload);
                        parse_osc_query(&payload, &mut on_query);
                        payload.clear();
                        self.payload = payload;
                        self.state = ScanState::Ground;
                    }
                    0x1b => {
                        // ESC ESC：前一个 ESC 算 payload 的一部分，继续等 ST
                    }
                    _ => {
                        if self.payload.len() < 510 {
                            self.payload.push(0x1b);
                            self.payload.push(byte);
                        }
                        self.state = ScanState::Osc;
                    }
                },
            }
        }
    }
}

/// 解析 CSI 参数（不含 final byte）。
fn parse_csi_query(payload: &[u8], final_byte: u8) -> Option<TerminalQueryKind> {
    let text = std::str::from_utf8(payload).ok()?;
    match final_byte {
        b'c' => {
            if let Some(rest) = text.strip_prefix('>') {
                let first = rest.split(';').next().unwrap_or("");
                if first.is_empty() || first == "0" {
                    return Some(TerminalQueryKind::Da2);
                }
                return None;
            }
            // DA1：CSI c / CSI 0 c；带 ? 的是应答而不是查询。
            if text.starts_with('?') {
                return None;
            }
            let first = text.split(';').next().unwrap_or("");
            if first.is_empty() || first == "0" {
                return Some(TerminalQueryKind::Da1);
            }
            None
        }
        b'n' => {
            let (private, body) = match text.strip_prefix('?') {
                Some(rest) => (true, rest),
                None => (false, text),
            };
            let first = body.split(';').next().unwrap_or("");
            match first {
                "5" => Some(TerminalQueryKind::DsrStatus),
                "6" => Some(TerminalQueryKind::DsrCursor { private }),
                _ => None,
            }
        }
        b'p' => {
            // DECRQM：CSI Ps $ p（ANSI）或 CSI ? Ps $ p（DEC private）
            let (ansi, body) = match text.strip_prefix('?') {
                Some(rest) => (false, rest),
                None => (true, text),
            };
            let body = body.strip_suffix('$')?;
            let mode = body.split(';').next()?.parse::<u16>().ok()?;
            Some(TerminalQueryKind::DecRqm { ansi, mode })
        }
        b't' => match text.split(';').next().unwrap_or("") {
            "14" => Some(TerminalQueryKind::WindowPixels),
            "16" => Some(TerminalQueryKind::CellPixels),
            "18" => Some(TerminalQueryKind::WindowChars),
            _ => None,
        },
        _ => None,
    }
}

/// 解析 OSC payload（不含 OSC 引导符与结束符）。
fn parse_osc_query(payload: &[u8], on_query: &mut impl FnMut(TerminalQueryKind)) {
    let Ok(text) = std::str::from_utf8(payload) else { return };
    let mut parts = text.split(';');
    let Some(ident) = parts.next().and_then(|s| s.parse::<u16>().ok()) else {
        return;
    };
    match ident {
        4 => {
            let rest: Vec<&str> = parts.collect();
            for pair in rest.chunks_exact(2) {
                let Ok(index) = pair[0].parse::<u16>() else { continue };
                if index <= 255 && pair[1] == "?" {
                    on_query(TerminalQueryKind::Osc4(index));
                }
            }
        }
        10 => {
            if parts.next() == Some("?") {
                on_query(TerminalQueryKind::Osc10);
            }
        }
        11 => {
            if parts.next() == Some("?") {
                on_query(TerminalQueryKind::Osc11);
            }
        }
        12 => {
            if parts.next() == Some("?") {
                on_query(TerminalQueryKind::Osc12);
            }
        }
        _ => {}
    }
}

/// 从 xterm.js 发回来的应答中拆出每一条可路由的序列。
///
/// xterm.js 的 `onData` 可能把多条应答串在同一个字符串里，所以这里按
/// 转义序列逐条解析，分别与查询匹配；任何无法识别的片段都不会写进 PTY。
fn parse_terminal_response(data: &[u8]) -> Vec<(TerminalQueryKind, Vec<u8>)> {
    let mut out = Vec::new();
    let mut i = 0usize;
    while i < data.len() {
        if data[i] != 0x1b || i + 1 >= data.len() {
            i += 1;
            continue;
        }
        match data[i + 1] {
            b'[' => {
                let start = i;
                // CSI: 参数/前缀直到 final byte
                let mut j = i + 2;
                while j < data.len() && !(0x40..=0x7e).contains(&data[j]) {
                    j += 1;
                }
                if j >= data.len() {
                    break;
                }
                let text = String::from_utf8_lossy(&data[i + 2..j]).to_string();
                match data[j] {
                    b'c' => {
                        if let Some(rest) = text.strip_prefix('>') {
                            let first = rest.split(';').next().unwrap_or("");
                            if first == "0" || first.is_empty() {
                                out.push((TerminalQueryKind::Da2, data[start..=j].to_vec()));
                            }
                        } else if text.starts_with('?') {
                            // DA1 应答固定是 ESC[?...c
                            out.push((TerminalQueryKind::Da1, data[start..=j].to_vec()));
                        }
                    }
                    b'n' => {
                        if text == "0" {
                            out.push((TerminalQueryKind::DsrStatus, data[start..=j].to_vec()));
                        }
                    }
                    b'R' => {
                        let (private, body) = match text.strip_prefix('?') {
                            Some(rest) => (true, rest),
                            None => (false, text.as_str()),
                        };
                        let values: Vec<&str> = body.split(';').collect();
                        if values.len() == 2
                            && values[0].parse::<u32>().is_ok()
                            && values[1].parse::<u32>().is_ok()
                        {
                            out.push((
                                TerminalQueryKind::DsrCursor { private },
                                data[start..=j].to_vec(),
                            ));
                        }
                    }
                    b'y' => {
                        let (ansi, body) = match text.strip_prefix('?') {
                            Some(rest) => (false, rest),
                            None => (true, text.as_str()),
                        };
                        let Some(body) = body.strip_suffix('$') else {
                            i = j + 1;
                            continue;
                        };
                        let mut values = body.split(';');
                        let mode = values.next().and_then(|s| s.parse::<u16>().ok());
                        let value = values.next().and_then(|s| s.parse::<u16>().ok());
                        if let (Some(mode), Some(_value)) = (mode, value) {
                            out.push((
                                TerminalQueryKind::DecRqm { ansi, mode },
                                data[start..=j].to_vec(),
                            ));
                        }
                    }
                    b't' => {
                        let first = text.split(';').next().unwrap_or("");
                        let kind = match first {
                            "4" => Some(TerminalQueryKind::WindowPixels),
                            "6" => Some(TerminalQueryKind::CellPixels),
                            "8" => Some(TerminalQueryKind::WindowChars),
                            _ => None,
                        };
                        if let Some(kind) = kind {
                            out.push((kind, data[start..=j].to_vec()));
                        }
                    }
                    _ => {}
                }
                i = j + 1;
            }
            b']' => {
                let start = i;
                let mut j = i + 2;
                let mut terminated = false;
                while j < data.len() {
                    if data[j] == 0x07 {
                        j += 1;
                        terminated = true;
                        break;
                    }
                    if data[j] == 0x1b && j + 1 < data.len() && data[j + 1] == b'\\' {
                        j += 2;
                        terminated = true;
                        break;
                    }
                    j += 1;
                }
                if !terminated {
                    break;
                }
                let payload = &data[i + 2..j];
                // payload 末尾含 BEL 或 ESC\，解析时先剥掉
                let body = if payload.ends_with(&[0x07]) {
                    &payload[..payload.len() - 1]
                } else {
                    &payload[..payload.len().saturating_sub(2)]
                };
                let text = String::from_utf8_lossy(body);
                let mut parts = text.split(';');
                let ident = parts.next().and_then(|s| s.parse::<u16>().ok());
                if let Some(ident) = ident {
                    let kind = match ident {
                        4 => parts.next().and_then(|s| s.parse::<u16>().ok()).map(TerminalQueryKind::Osc4),
                        10 => Some(TerminalQueryKind::Osc10),
                        11 => Some(TerminalQueryKind::Osc11),
                        12 => Some(TerminalQueryKind::Osc12),
                        _ => None,
                    };
                    if let Some(kind) = kind {
                        out.push((kind, data[start..j].to_vec()));
                    }
                }
                i = j;
            }
            _ => i += 2,
        }
    }
    out
}

/// 生成「会话数已达上限」错误。
pub fn limit_error(max: usize) -> String {
    format!(
        "{}（{} 个），请先关闭一个标签页再新建",
        LIMIT_ERR_PREFIX, max
    )
}

/// 判断错误是不是「会话数已达上限」。
pub fn is_limit_error(e: &str) -> bool {
    e.starts_with(LIMIT_ERR_PREFIX)
}

#[derive(Debug, Clone, serde::Serialize)]
pub struct ExitInfo {
    pub code: i32,
    pub signal: Option<i32>,
}

/// 客户端挂载信息
pub struct AttachInfo {
    pub cid: u64,
    pub rx: mpsc::Receiver<QueuedOutput>,
    /// 与有界输出队列分开；只在队列排空之后向浏览器发送退出状态。
    pub exited: oneshot::Receiver<ExitInfo>,
    /// 需要回放给客户端的输出
    pub replay: Vec<u8>,
    /// 会话当前是否处于备用屏幕
    pub alt_screen: bool,
    /// 回放里没有备用屏幕入口，客户端需要自己先切进去
    pub need_alt_enter: bool,
}

#[derive(Debug, Clone, serde::Serialize)]
pub struct SessionInfo {
    pub id: String,
    pub shell: String,
    pub cwd: String,
    pub pid: Option<u32>,
    pub cols: u16,
    pub rows: u16,
    pub clients: usize,
    pub alive: bool,
    /// 是否处于备用屏幕（全屏 TUI）
    pub alt_screen: bool,
    pub created: u64,
    /// 回放缓冲区占用字节数（长期挂着的会话可以据此判断内存占用）
    pub replay_bytes: usize,
}

pub struct QueuedOutput {
    pub data: Bytes,
    // 发送中仍计入预算，直到该帧完成或连接放弃。
    _budget: OwnedSemaphorePermit,
}

struct ClientOutput {
    id: u64,
    output: mpsc::Sender<QueuedOutput>,
    byte_budget: Arc<Semaphore>,
    exited: oneshot::Sender<ExitInfo>,
}

impl ClientOutput {
    fn try_send(&self, bytes: &Bytes) -> bool {
        let Ok(charge) = u32::try_from(bytes.len()) else {
            return false;
        };
        let Ok(budget) = self.byte_budget.clone().try_acquire_many_owned(charge) else {
            return false;
        };
        self.output
            .try_send(QueuedOutput {
                data: bytes.clone(),
                _budget: budget,
            })
            .is_ok()
    }
}

// AI-ONLY-BEGIN agent-input-state-type
#[cfg(feature = "ai")]
#[derive(Clone, Copy, Default)]
pub struct AgentInputState {
    pub generation: u64,
    pub output_at: u64,
    pub partial: bool,
}
// AI-ONLY-END agent-input-state-type

pub struct Session {
    pub id: String,
    pub shell: String,
    pub cwd: String,
    pub pid: Option<u32>,
    /// 环境标记值（写进所有子孙进程的 environ，用于结束会话时清理整棵进程树）
    marker: String,
    master: Mutex<Box<dyn MasterPty + Send>>,
    // AI-ONLY-BEGIN prompt-rcfile-field
    #[cfg(feature = "ai")]
    prompt_rcfile: Mutex<Option<PromptRcfile>>,
    // AI-ONLY-END prompt-rcfile-field
    // AI-ONLY-BEGIN agent-input-state-field
    #[cfg(feature = "ai")]
    input_state: Mutex<AgentInputState>,
    // AI-ONLY-END agent-input-state-field
    input_tx: InputQueue,
    leader: Process,
    size: Mutex<PtySize>,
    /// 每个客户端一条队列，队列里放的是**已经打包好的完整帧**（含类型字节），
    /// 直接投递给 WebSocket 即可，避免二次包帧。
    /// 同时是回放与实时输出的交接锁：需要两把锁时先取 clients，再取 replay。
    clients: Mutex<Vec<ClientOutput>>,
    replay: Mutex<ReplayBuffer>,
    // Acquired only with the replay mutex already held: snapshot and checkpoint are atomic.
    replay_mouse: Mutex<ReplayMouse>,
    exit: Mutex<Option<ExitInfo>>,
    alt: Mutex<AltScreenTracker>,
    alive: AtomicBool,
    /// 顶层 shell 已回收，正在排空 PTY；期间拒绝写入，不关闭仍在排队的输出。
    draining: AtomicBool,
    /// 已完成退出排空或收到关闭请求（关闭标签页 / 回收 / 服务停止）。
    /// 读线程靠它退出：即使还有进程占着 PTY slave 导致 read 永不返回，
    /// 也能在 poll 超时后自己收尾，不会永久占着一个阻塞线程。
    shutdown: AtomicBool,
    /// kill() 是否已经执行过（幂等，避免重复写日志 / 重复扫描 /proc）
    killed: AtomicBool,
    first_output: AtomicBool,
    /// 有没有客户端成功挂载过（用于识别「建了但没人连」的孤儿会话）
    ever_attached: AtomicBool,
    last_active: Mutex<Instant>,
    created: Instant,
    client_seq: AtomicU64,
    /// 会话自创建以来累计写出的字节数（单调递增，不因回放缓冲裁剪而回退）。
    /// AI agent 用它标记「这条命令之前/之后的输出分界」。
    total_out: AtomicU64,
    /// 回放缓冲区头部已经丢弃的字节数（= total_out - replay.len() 的近似）。
    replay_dropped: AtomicU64,
    /// 跨读块的终端查询扫描器（OSC/DA）。
    query_scanner: Mutex<TerminalQueryScanner>,
    /// 已看到查询、但还没有收到应答的记录。
    pending_queries: Mutex<Vec<PendingTerminalQuery>>,
}

impl Session {
    fn spawn(
        cfg: &Config,
        id: String,
        cols: u16,
        rows: u16,
    ) -> Result<Arc<Session>, String> {
        Process::ensure_supported().map_err(|e|
            format!("无法安全管理 PTY 子进程：需 Linux 5.1+、可读 /proc 并允许 pidfd_send_signal（{}）", e))?;
        let (shell, cwd) = if let Some(id) = &cfg.terminal_identity {
            // Account removal/reassignment while the supervisor is running must not
            // silently create new shells under a stale UID or daemon identity.
            #[cfg(not(feature = "store"))]
            crate::account::Identity::resolve(&id.spec())?;
            #[cfg(feature = "store")]
            if crate::store::identity(std::path::Path::new(&id.home))?.spec() != id.spec() {
                return Err("应用账号已变化，拒绝启动终端".into());
            }
            (cfg.shell.clone(), cfg.cwd.clone())
        } else { (resolve_shell(&cfg.shell), resolve_cwd(&cfg.cwd)) };
        // 尺寸必须在这里再钳一次：HTTP / WebSocket 传进来的值未必经过校验，
        // 65535x65535 的 PTY 会让 TUI 程序按巨大的行列数分配缓冲区。
        let size = PtySize {
            rows: rows.clamp(2, MAX_ROWS),
            cols: cols.clamp(2, MAX_COLS),
            pixel_width: 0,
            pixel_height: 0,
        };

        let pty_system = native_pty_system();
        let pair = pty_system
            .openpty(size)
            .map_err(|e| format!("创建 PTY 失败: {}", e))?;

        // 先准备 I/O，初始化失败时尚未启动 shell，不遗留无人回收的进程。
        let mut reader = pair
            .master
            .try_clone_reader()
            .map_err(|e| format!("读取 PTY 失败: {}", e))?;
        // 从 master 侧取写入端：写入 master 的内容就是终端程序的输入。
        let mut writer = pair
            .master
            .take_writer()
            .map_err(|e| format!("写入 PTY 失败: {}", e))?;

        // 会话标记：128 位随机 id 本身就唯一，直接复用。
        // 所有子孙进程都会继承这个环境变量（environ 在 exec 时固定），
        // 结束会话时据此扫描 /proc，把 setsid / nohup 出去的后台进程也找出来。
        let marker = format!("{}-{}", cfg.instance_tag(), id);
        let mut cmd = if let Some(id) = &cfg.terminal_identity {
            let mut c = CommandBuilder::new("/proc/self/exe");
            c.args(["--internal-launch-terminal", &id.spec(), &cwd, &shell]);
            c.cwd("/"); // Never enter an account-selected directory while privileged.
            c.env_clear(); // No inherited TRIM_*, proxy tokens, agent sockets or loader variables.
            c
        } else { let mut c = CommandBuilder::new(&shell); c.cwd(&cwd); c };
        for (k, v) in child_env(&shell, &cwd, &cfg.instance_tag(), &marker) {
            cmd.env(k, v);
        }
        if let Some(id) = &cfg.terminal_identity {
            cmd.env("HOME", &id.home); cmd.env("USER", &id.name); cmd.env("LOGNAME", &id.name);
        }
        #[cfg(feature = "store")]
        cmd.env("TMPDIR", &cwd); // no shared writable /tmp for store PTYs
        // AI-ONLY-BEGIN prompt-rcfile-use
        // bash 的完成标记走 --rcfile：加载用户的 .bashrc 后再把标记函数
        // 插到 PROMPT_COMMAND 最前面。只靠环境变量 PROMPT_COMMAND 的话，
        // starship / oh-my-posh / 用户 .bashrc 会把它覆盖，标记就没了。
        // （--no-default-features 编译时下面的 cfg 把它排除在二进制之外。）
        #[cfg(feature = "ai")]
        let mut prompt_rcfile: Option<PromptRcfile> = None;
        #[cfg(feature = "ai")]
        if !cfg!(feature = "store") && shell_is_bash(&shell) {
            match write_prompt_rcfile(&id, cfg.terminal_identity.as_ref()) {
                Ok(path) => {
                    cmd.arg("--rcfile");
                    cmd.arg(&path.path);
                    prompt_rcfile = Some(path);
                }
                Err(e) => crate::log_warn!(
                    "会话 {} 的 bash rcfile 写入失败（完成标记不可用）: {}",
                    id,
                    e
                ),
            }
        }
        // AI-ONLY-END prompt-rcfile-use

        let mut child = match pair.slave.spawn_command(cmd) {
            Ok(child) => child,
            Err(e) => {
                // AI-ONLY-BEGIN prompt-rcfile-cleanup-spawn-err
                #[cfg(feature = "ai")]
                drop(prompt_rcfile);
                // AI-ONLY-END prompt-rcfile-cleanup-spawn-err
                return Err(format!("启动 shell 失败: {}", e));
            }
        };
        let pid = child.process_id();
        // Capture *before* the wait thread starts. Even an already exited child
        // is still ours (unreaped here), so the PID cannot name another process.
        let leader = match pid.and_then(|pid| Process::open(pid).ok()) {
            Some(process) => process,
            None => {
                // No waiter exists yet. Clean up this direct child on init failure;
                // do not publish a shell that we cannot subsequently identify.
                if let Some(pid) = pid.filter(|pid| *pid > 1) {
                    unsafe { libc::kill(pid as i32, libc::SIGKILL); }
                } else {
                    let _ = child.kill();
                }
                let _ = child.wait();
                // AI-ONLY-BEGIN prompt-rcfile-cleanup-identity-error
                #[cfg(feature = "ai")]
                drop(prompt_rcfile);
                // AI-ONLY-END prompt-rcfile-cleanup-identity-error
                return Err("未能绑定 PTY 子进程身份，已取消创建".into());
            }
        };

        let (input_tx, mut input_rx) = InputQueue::new(INPUT_QUEUE, INPUT_QUEUE_BYTES);
        // 读线程要用的 master fd：poll 用它等待「有数据可读」。
        // 注：reader 自己持有一份 dup，所以即使这里拿不到 fd 也不影响读取。
        let master_fd = pair.master.as_raw_fd().unwrap_or(-1);

        let session = Arc::new(Session {
            id: id.clone(),
            shell: shell.clone(),
            cwd: cwd.clone(),
            pid,
            marker,
            master: Mutex::new(pair.master),
            // AI-ONLY-BEGIN prompt-rcfile-init
            #[cfg(feature = "ai")]
            prompt_rcfile: Mutex::new(prompt_rcfile),
            // AI-ONLY-END prompt-rcfile-init
            // AI-ONLY-BEGIN agent-input-state-init
            #[cfg(feature = "ai")]
            input_state: Mutex::new(AgentInputState::default()),
            // AI-ONLY-END agent-input-state-init
            input_tx,
            leader,
            size: Mutex::new(size),
            clients: Mutex::new(Vec::new()),
            replay: Mutex::new(ReplayBuffer::default()),
            replay_mouse: Mutex::new(ReplayMouse::default()),
            exit: Mutex::new(None),
            alt: Mutex::new(AltScreenTracker::default()),
            alive: AtomicBool::new(true),
            draining: AtomicBool::new(false),
            shutdown: AtomicBool::new(false),
            killed: AtomicBool::new(false),
            first_output: AtomicBool::new(false),
            ever_attached: AtomicBool::new(false),
            last_active: Mutex::new(Instant::now()),
            created: Instant::now(),
            total_out: AtomicU64::new(0),
            replay_dropped: AtomicU64::new(0),
            client_seq: AtomicU64::new(0),
            query_scanner: Mutex::new(TerminalQueryScanner::new()),
            pending_queries: Mutex::new(Vec::new()),
        });

        // 写入线程：把输入队列的字节真正写进 PTY。
        tokio::task::spawn_blocking(move || {
            while let Some(data) = input_rx.blocking_recv() {
                if writer.write_all(&data.data).is_err() {
                    // 关闭输入队列，但只有 wait() 才能发布 shell 的真实退出码。
                    crate::log_debug!("会话的 PTY 写入端已关闭");
                    break;
                }
            }
        });

        // 子进程回收线程：与 PTY 读取线程**解耦**。
        //
        // 旧实现把 Child 句柄放在读取线程里，等「PTY 读到 EOF」才 wait 回收。
        // 但 EOF 依赖所有持有 slave fd 的进程都退出：终端里跑 `sleep 999 &`
        // 再退出 shell 时，后台进程仍持有 slave fd，master 永远读不到 EOF，
        // 于是 shell 变成僵尸进程、客户端收不到退出通知、会话一直占着名额。
        //
        // 独立 wait 立即回收进程；通知客户端前允许读线程排完剩余字节，但不无限等 EOF。
        let (reader_done, reader_finished) = std::sync::mpsc::channel::<()>();
        let weak_child = Arc::downgrade(&session);
        tokio::task::spawn_blocking(move || {
            let info = match child.wait() {
                Ok(st) => ExitInfo {
                    code: st.exit_code() as i32,
                    signal: exit_signal(&st),
                },
                Err(e) => {
                    crate::log_warn!("等待子进程退出失败: {}", e);
                    ExitInfo {
                        code: -1,
                        signal: None,
                    }
                }
            };
            if let Some(s) = weak_child.upgrade() {
                s.draining.store(true, Ordering::Relaxed);
                let _ = reader_finished.recv_timeout(EXIT_DRAIN_TIMEOUT);
                s.on_child_exit(info);
            }
        });

        // 读取线程：只负责把 PTY 输出推给所有客户端。
        //
        // 用 poll 等可读而不是直接阻塞 read：如果终端里跑的进程自己 setsid / nohup
        // 逃出了会话、并且一直占着 PTY slave，read 永远不会返回，这个线程就会
        // 永久卡住（每关一个这样的标签页就漏一个线程 + fd + 栈内存）。
        // poll 每秒醒一次，发现会话已被结束就退出，同时不影响正常读取延迟。
        let weak = Arc::downgrade(&session);
        tokio::task::spawn_blocking(move || {
            let mut buf = [0u8; READ_BUF];
            loop {
                if master_fd >= 0 {
                    let Some(s) = weak.upgrade() else { break };
                    if s.shutting_down() {
                        break;
                    }
                    let mut pfd = libc::pollfd {
                        fd: master_fd,
                        events: libc::POLLIN,
                        revents: 0,
                    };
                    let rc = unsafe { libc::poll(&mut pfd, 1, READ_POLL_MS) };
                    drop(s);
                    if rc == 0 {
                        continue; // 超时：回到循环顶部检查会话状态
                    }
                    if rc < 0 {
                        let err = std::io::Error::last_os_error();
                        if err.kind() == std::io::ErrorKind::Interrupted {
                            continue;
                        }
                        break;
                    }
                    if pfd.revents & libc::POLLNVAL != 0 {
                        break;
                    }
                }
                let n = match reader.read(&mut buf) {
                    Ok(0) => break,
                    Ok(n) => n,
                    Err(ref e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
                    Err(_) => break,
                };
                match weak.upgrade() {
                    Some(s) => {
                        s.first_output.store(true, Ordering::Relaxed);
                        s.push_output(&buf[..n]);
                    }
                    None => break,
                }
            }
            let _ = reader_done.send(());
        });

        Ok(session)
    }

    fn queue_startup(self: &Arc<Self>, startup: Option<String>) {
        // 新会话自动键入的命令：等 shell 吐出第一段输出（提示符）后再发送，
        // 这样即使命令不存在，shell 也只是报一行错，不会连提示符一起吃掉。
        if let Some(command) = startup.filter(|c| !c.trim().is_empty()) {
            if !command_available(&command) {
                crate::log_warn!("启动命令的第一段在 PATH 中找不到，仍会照常键入");
            }
            let weak = Arc::downgrade(self);
            tokio::spawn(async move {
                let deadline = Instant::now() + Duration::from_secs(5);
                loop {
                    match weak.upgrade() {
                        Some(s) => {
                            if !s.accepts_input() { return; }
                            if s.first_output.load(Ordering::Relaxed) {
                                break;
                            }
                        }
                        None => return,
                    }
                    if Instant::now() > deadline {
                        break;
                    }
                    tokio::time::sleep(Duration::from_millis(25)).await;
                }
                tokio::time::sleep(Duration::from_millis(150)).await;
                if let Some(s) = weak.upgrade() {
                    let mut payload = command.trim().to_string().into_bytes();
                    payload.push(b'\n');
                    let _ = s.write_input(payload).await;
                }
            });
        }
    }

    /// 输出分发给所有客户端，并写入回放缓冲区。
    fn push_output(&self, data: &[u8]) {
        self.track_terminal_queries(data);
        // 注册客户端和发布输出使用同一交接边界。否则 attach 可能既在回放快照
        // 中看到这一块，又在自己的实时队列中收到它，重复 CSI 或文本。
        let mut clients = self.clients.lock().unwrap_or_else(|e| e.into_inner());
        // 排空超时时，读线程仍可能刚读到下一块；退出后不再修改已定稿的回放。
        if !self.is_alive() {
            return;
        }
        {
            let mut replay = self.replay.lock().unwrap_or_else(|e| e.into_inner());
            let chunk_start = self.total_out.load(Ordering::Relaxed);
            let retained_start = chunk_start - replay.len() as u64;
            let entered_at = {
                let mut alt = self.alt.lock().unwrap_or_else(|e| e.into_inner());
                alt.feed(data, chunk_start);
                alt.modes.entered_at
            };
            replay.extend_from_slice(data);
            // 只在超过「软上限 + 滞后量」时裁剪一次，并裁回软上限附近。
            // 旧实现每读一块（16KB）就 drain 一次 16KB，等于每次都 memmove
            // 整个 1MB 缓冲区；大文件 cat / 编译输出时白烧几十倍 CPU。
            if replay.len() > REPLAY_CAP + REPLAY_TRIM_SLACK {
                let excess = replay.len() - REPLAY_CAP;
                // 裁掉就会丢掉「进入备用屏幕」那个起点：客户端就进不了备用屏幕，
                // TUI 的重绘会画到主屏上，画面就乱了。
                // 所以在硬上限之前先不裁，保留完整的一次 TUI 会话。
                let alt_would_be_cut = entered_at.is_some_and(|at| {
                    (retained_start..retained_start + excess as u64).contains(&at)
                });
                if !(alt_would_be_cut && replay.len() < REPLAY_HARD_CAP) {
                    // 裁剪点必须落在转义序列边界上，否则客户端会把半条序列
                    // 当成普通文本打印出来（README §7 承诺按序列边界裁剪）。
                    // 判断不出来时退回按字节裁，保证缓冲区不会无限增长。
                    // 裁剪点要落在序列边界上，所以可能比 excess 稍大；
                    // 但绝不能裁到刚写进来的这一块里（否则下面算 start 会下溢 panic，
                    // release 是 panic = abort，一次就越界把服务打死）。
                    let max_cut = replay.len().saturating_sub(data.len());
                    let cut = match safe_cut_point(&replay, excess) {
                        Some(c) => c,
                        None => {
                            crate::log_warn!(
                                "会话 {} 的回放缓冲区头部存在无法识别的转义序列，按字节裁剪",
                                self.id
                            );
                            excess
                        }
                    }
                    .min(max_cut);
                    self.replay_mouse.lock().unwrap_or_else(|e| e.into_inner()).discard(&replay[..cut]);
                    replay.discard(cut);
                }
            }
            // 记录累计输出量：AI agent 用它给「命令执行前后的输出」打边界
            self.total_out
                .fetch_add(data.len() as u64, Ordering::Relaxed);
            self.replay_dropped.store(
                self.total_out
                    .load(Ordering::Relaxed)
                    .saturating_sub(replay.len() as u64),
                Ordering::Relaxed,
            );
        }
        // An unattached background job only needs replay, not an unused network frame.
        if clients.is_empty() {
            return;
        }
        let frame = Bytes::from(proto::frame(proto::S_OUTPUT, data));
        // 队列满说明客户端消费不过来，直接断开让它重连并回放，避免拖慢其它标签页。
        let before = clients.len();
        clients.retain(|client| client.try_send(&frame));
        let dropped = before - clients.len();
        if dropped > 0 {
            crate::log_warn!(
                "会话 {} 有 {} 个客户端消费不过来，已断开（请重连回放）",
                self.id,
                dropped
            );
        }
    }

    /// 子进程退出：记录退出码并通知客户端。
    fn on_child_exit(&self, info: ExitInfo) {
        // 与挂载和发布输出共用交接锁，确保退出状态只发生在最后一块输出之后。
        let mut clients = self.clients.lock().unwrap_or_else(|e| e.into_inner());
        {
            let mut exit = self.exit.lock().unwrap_or_else(|e| e.into_inner());
            if exit.is_some() {
                return;
            }
            *exit = Some(info.clone());
        }
        self.alive.store(false, Ordering::Relaxed);
        self.shutdown.store(true, Ordering::Relaxed);
        self.input_tx.bytes.close();
        // AI-ONLY-BEGIN prompt-rcfile-exit
        #[cfg(feature = "ai")]
        drop(self.prompt_rcfile.lock().unwrap_or_else(|e| e.into_inner()).take());
        // AI-ONLY-END prompt-rcfile-exit

        for ClientOutput { output, exited, .. } in clients.drain(..) {
            let _ = exited.send(info.clone());
            drop(output);
        }
    }

    /// 挂载一个客户端。
    ///
    /// 注册实时队列与取得回放快照不可拆开。每块输出恰好由其中一路交给新客户端。
    /// 全屏 TUI 的备用屏入口被裁掉时，由客户端补入入口，再请求前台程序重绘。
    pub fn attach(self: &Arc<Self>) -> AttachInfo {
        let (tx, rx) = mpsc::channel::<QueuedOutput>(CLIENT_QUEUE);
        let (exit_tx, exited) = oneshot::channel();
        let cid = self.client_seq.fetch_add(1, Ordering::Relaxed) + 1;
        let (replay, alt_screen, need_alt_enter) = {
            let mut clients = self.clients.lock().unwrap_or_else(|e| e.into_inner());
            let buf = self.replay.lock().unwrap_or_else(|e| e.into_inner());
            let entered_at = self.alt.lock().unwrap_or_else(|e| e.into_inner()).modes.entered_at;
            let alt_screen = entered_at.is_some();
            let has_entry = entered_at.is_some_and(|at| at >= self.replay_dropped.load(Ordering::Relaxed));
            // 活会话的末尾可能是一个拆开的 UTF-8 字符或 ANSI 序列。
            // 下一片通过实时队列送给同一个解析器，必须保留它的前半片。
            let start = buf.iter().take_while(|b| (**b & 0xc0) == 0x80).count();
            // Restore only modes set in discarded output, *before* retained bytes.
            // A retained reset/set still wins. Never append escape sequences to an
            // unfinished live UTF-8/CSI tail or inject them into the PTY/AI output.
            let mut replay = Vec::with_capacity(buf.len() - start + 16);
            self.replay_mouse.lock().unwrap_or_else(|e| e.into_inner()).prefix(&mut replay);
            if self.is_alive() {
                replay.extend_from_slice(&buf[start..]);
            } else {
                replay.extend_from_slice(trim_to_safe(&buf[start..]));
            }
            if let Some(info) = self.exit_info() {
                let _ = exit_tx.send(info);
            } else if self.is_alive() {
                clients.push(ClientOutput {
                    id: cid,
                    output: tx,
                    byte_budget: Arc::new(Semaphore::new(CLIENT_QUEUE_BYTES)),
                    exited: exit_tx,
                });
            }
            (replay, alt_screen, alt_screen && !has_entry)
        };
        self.ever_attached.store(true, Ordering::Relaxed);
        self.touch();

        AttachInfo {
            cid,
            rx,
            exited,
            replay,
            alt_screen,
            need_alt_enter,
        }
    }

    /// 卸载客户端。
    pub fn detach(&self, cid: u64) {
        self.clients
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .retain(|client| client.id != cid);
        self.touch();
    }

    /// 写入终端输入。
    ///
    /// 不能无限期等待：输入队列是有界的（1024 条），PTY 写不动时
    /// （前台程序不读 stdin、或粘贴了超大段文本）队列会填满，
    /// 这里就会一直挂着 —— 而调用方是 WebSocket 的事件循环，
    /// 一旦卡住，输出转发和心跳都会停，前端表现为「终端卡死」。
    /// 所以这里加超时：超时后放弃这次输入并报错，让前端知道发生了什么。
    pub async fn write_input(&self, data: Vec<u8>) -> Result<(), String> {
        if data.is_empty() {
            return Ok(());
        }
        if !self.accepts_input() {
            return Err("会话已结束".to_string());
        }
        let slot = self.input_slot(data.len()).await?;
        // AI-ONLY-BEGIN record-manual-input
        #[cfg(feature = "ai")]
        let mut state = self.input_state.lock().unwrap_or_else(|e| e.into_inner());
        #[cfg(feature = "ai")]
        self.note_input(&mut state, &data);
        // AI-ONLY-END record-manual-input
        slot.send(data);
        Ok(())
    }

    async fn input_slot(&self, len: usize) -> Result<InputSlot<'_>, String> {
        let slot = self.input_tx.reserve(len).await?;
        if self.accepts_input() { Ok(slot) } else { Err("会话已结束".into()) }
    }

    // AI-ONLY-BEGIN agent-input-state-methods
    #[cfg(feature = "ai")]
    pub fn agent_input_state(&self) -> AgentInputState {
        *self.input_state.lock().unwrap_or_else(|e| e.into_inner())
    }

    #[cfg(feature = "ai")]
    fn note_input(&self, state: &mut AgentInputState, bytes: &[u8]) {
        state.generation = state.generation.wrapping_add(1);
        state.output_at = self.output_seq();
        state.partial = !matches!(bytes.last(), Some(b'\r' | b'\n' | 0x03));
    }

    /// Reserve space before locking so that backpressure never blocks manual input
    /// while the agent checks ownership. Validate and enqueue in one critical section.
    #[cfg(feature = "ai")]
    pub async fn write_agent_input(&self, data: Vec<u8>, expected: u64, require_shell: bool)
        -> Result<AgentInputState, String> {
        let slot = self.input_slot(data.len()).await?;
        let mut state = self.input_state.lock().unwrap_or_else(|e| e.into_inner());
        if !self.accepts_input() || state.generation != expected
            || (require_shell && (state.partial || !self.top_shell_foreground())) {
            return Err("终端输入或前台程序已变化，未提交新的输入。".into());
        }
        self.note_input(&mut state, &data);
        slot.send(data);
        Ok(*state)
    }
    // AI-ONLY-END agent-input-state-methods

    /// 当前前台进程组身份：`(pgid, 进程组组长 /proc starttime)`。
    ///
    /// 只比较 pgid 不够：进程退出后 pgid 可能被复用；starttime 是内核
    /// 分配的单调值，可以区分「同一个 pgid 换了一个进程」。
    fn foreground_identity(&self) -> Option<(i32, u64)> {
        let master = self.master.lock().unwrap_or_else(|e| e.into_inner());
        let fd = master.as_raw_fd()?;
        if fd < 0 {
            return None;
        }
        let pgid = unsafe { libc::tcgetpgrp(fd) };
        if pgid <= 0 {
            return None;
        }
        drop(master);
        let start = proc_start_time(pgid as u32)?;
        Some((pgid, start))
    }

    // AI-ONLY-BEGIN verify-agent-foreground
    /// A preparatory clear-line signal is only appropriate when the original
    /// shell owns the terminal. An unknown foreground identity is not permission.
    #[cfg(feature = "ai")]
    pub fn top_shell_foreground(&self) -> bool {
        matches!((self.pid, self.foreground_identity()),
            (Some(shell), Some((pgid, _))) if pgid > 0 && pgid as u32 == shell)
    }
    // AI-ONLY-END verify-agent-foreground

    /// 查询发生时，记录“谁有能力读取这个应答”。
    fn query_recipient(&self, foreground: Option<(i32, u64)>) -> Option<QueryRecipient> {
        let (pgid, start) = foreground?;
        if Some(pgid as u32) == self.pid {
            // 前台是 shell：可能由命令替换/提示符工具在 shell 进程组里查询。
            // 记录同进程组的子进程；如果连一个都没有，说明查询者已经退出，
            // 此时绝不能把应答写回 shell 的键盘输入。
            let children = shell_group_children(pgid as u32);
            if children.is_empty() {
                None
            } else {
                Some(QueryRecipient::ShellChildren {
                    shell_pgid: pgid,
                    children,
                })
            }
        } else {
            Some(QueryRecipient::Foreground { pgid, start })
        }
    }

    /// 扫描 PTY 输出里的 OSC 4/10/11/12 与 DA 查询。
    ///
    /// 扫描发生在把输出发给客户端**之前**，所以客户端 xterm.js 生成应答时，
    /// 服务端一定已经有一条对应的待匹配查询记录。
    fn track_terminal_queries(&self, data: &[u8]) {
        let mut queries = Vec::new();
        {
            let mut scanner = self
                .query_scanner
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            scanner.feed(data, |kind| queries.push(kind));
        }
        if queries.is_empty() {
            return;
        }

        let foreground = self.foreground_identity();
        let recipient = self.query_recipient(foreground);
        let now = Instant::now();
        let mut pending = self
            .pending_queries
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        pending.retain(|q| now.duration_since(q.at) <= TERMINAL_QUERY_TTL);

        for kind in queries {
            match &recipient {
                Some(recipient) => {
                    if pending.len() >= MAX_PENDING_QUERIES {
                        pending.remove(0);
                    }
                    pending.push(PendingTerminalQuery {
                        kind,
                        recipient: recipient.clone(),
                        at: now,
                    });
                    crate::log_debug!(
                        "终端查询已记录: {} recipient={:?}",
                        kind.label(),
                        recipient
                    );
                }
                None => {
                    // 查询来自 shell 自身或已退出的程序：无法确认接收者，直接丢弃。
                    crate::log_debug!("终端查询已丢弃（无法确认接收者）: {}", kind.label());
                }
            }
        }
    }

    /// 前端把 xterm.js 自动生成的查询应答送回来时调用。
    ///
    /// 只有同时满足以下条件的应答才写进 PTY：
    ///   1. 能找到一条尚未过期的同类查询；
    ///   2. 查询时记录的前台进程组/子进程仍然存活且仍在读这个 PTY；
    ///   3. 应答本身能完整解析。
    /// 其余情况一律丢弃，绝不落到 Shell 的 stdin。
    pub async fn write_terminal_response(&self, data: Vec<u8>) -> Result<(), String> {
        let parts = parse_terminal_response(&data);
        if parts.is_empty() {
            crate::log_debug!(
                "终端应答已丢弃（无法解析）: {}",
                preview_bytes(&data, 120)
            );
            return Ok(());
        }

        // A slow paste may hold the queue for a while. Check the query owner and
        // expiry only *after* capacity is available, immediately before delivery.
        let slot = self.input_slot(data.len()).await?;
        let current = self.foreground_identity();
        let now = Instant::now();
        let mut allowed = Vec::new();
        {
            let mut pending = self
                .pending_queries
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            pending.retain(|q| now.duration_since(q.at) <= TERMINAL_QUERY_TTL);

            for (kind, bytes) in parts {
                let matched = pending.iter().position(|q| {
                    q.kind == kind && recipient_matches(&q.recipient, current)
                });
                match matched {
                    Some(index) => {
                        let query = pending.remove(index);
                        crate::log_debug!(
                            "终端应答已放行: {} -> {:?} data={}",
                            kind.label(),
                            query.recipient,
                            preview_bytes(&bytes, 120)
                        );
                        allowed.extend_from_slice(&bytes);
                    }
                    None => {
                        crate::log_debug!(
                            "终端应答已丢弃: {}（没有匹配查询，或发起程序已退出/切到后台）",
                            kind.label()
                        );
                    }
                }
            }
        }

        if allowed.is_empty() {
            return Ok(());
        }
        // Terminal protocol replies are not user keystrokes/edits.
        slot.send(allowed);
        Ok(())
    }

    /// Apply only supplied dimensions. Publish the size we actually set, not
    /// values from the request (e.g. on reconnect or after the PTY has exited).
    pub fn resize(&self, cols: Option<u16>, rows: Option<u16>) -> (u16, u16) {
        let mut size = self.size.lock().unwrap_or_else(|e| e.into_inner());
        let cols = cols.map(|n| n.clamp(2, MAX_COLS)).unwrap_or(size.cols);
        let rows = rows.map(|n| n.clamp(2, MAX_ROWS)).unwrap_or(size.rows);
        if (size.cols, size.rows) != (cols, rows) && self.accepts_input() {
            let next = PtySize { cols, rows, ..*size };
            let master = self.master.lock().unwrap_or_else(|e| e.into_inner());
            if master.resize(next).is_ok() {
                *size = next;
                self.touch();
            }
        }
        (size.cols, size.rows)
    }

    /// 给 PTY 的**前台进程组**发信号。
    ///
    /// 用 tcgetpgrp 取真正的前台进程组，而不是会话的 pid：
    /// shell 会把自己的子进程放到新的进程组，tcsetpgrp 之后两者就不一样了。
    pub fn notify_foreground(&self, signo: libc::c_int) {
        let master = self.master.lock().unwrap_or_else(|e| e.into_inner());
        let Some(fd) = master.as_raw_fd() else { return };
        if fd < 0 {
            return;
        }
        let fg = unsafe { libc::tcgetpgrp(fd) };
        if fg > 0 {
            unsafe {
                libc::killpg(fg, signo);
            }
        }
    }

    /// 结束会话：把整个终端进程树（shell、前台 TUI、后台作业、nohup 出去的进程）
    /// 一起收掉，并让读线程在 1 秒内自行退出。
    ///
    /// 为什么不能只杀 shell：交互式 shell 开了作业控制，每条命令 / 后台作业
    /// 都有自己的进程组，`killpg(shell_pid)` 只打在 shell 自己那一组上；
    /// 旧实现里 `sleep 999 &` 这类后台作业在标签页关掉后仍然活着（已实际复现）。
    /// 按已绑定的会话首领与子进程标记检查 /proc，通过稳定句柄发信号。
    pub fn kill(&self) {
        self.kill_inner(true);
    }

    fn cleanup_target(&self) -> Target<'_> {
        Target { leader: &self.leader, marker: &self.marker }
    }

    fn kill_inner(&self, scan_tree: bool) {
        // 幂等：写线程失败与 DELETE / 回收 / 服务停止都可能调到 kill()
        if self.killed.swap(true, Ordering::SeqCst) {
            return;
        }
        self.alive.store(false, Ordering::Relaxed);
        // 先置 shutdown：读线程在 poll 超时后会自己退出（即使还有进程占着 slave）
        self.shutdown.store(true, Ordering::Relaxed);
        self.input_tx.bytes.close();

        if scan_tree {
            process_cleanup::kill_sessions(&[self.cleanup_target()]);
        }
        // AI-ONLY-BEGIN prompt-rcfile-kill
        #[cfg(feature = "ai")]
        drop(self.prompt_rcfile.lock().unwrap_or_else(|e| e.into_inner()).take());
        // AI-ONLY-END prompt-rcfile-kill
        crate::log_info!(
            "会话 {} 已结束 (pid={}, replay={}KB)",
            self.id,
            self.pid.unwrap_or(0),
            self.replay_len() / 1024
        );
    }

    /// 把回放缓冲区裁到 `cap` 以内（用于长期无客户端会话的内存回收）。
    pub fn trim_replay(&self, cap: usize) {
        let mut replay = self.replay.lock().unwrap_or_else(|e| e.into_inner());
        if replay.len() <= cap {
            // 最近裁掉的字节不占逻辑额度，但后备存储仍可在闲置时收缩。
            replay.shrink_to(cap.saturating_add(REPLAY_TRIM_SLACK));
            return;
        }
        let excess = replay.len() - cap;
        let cut = safe_cut_point(&replay, excess).unwrap_or(excess).min(replay.len());
        if cut == 0 {
            return;
        }
        self.replay_mouse.lock().unwrap_or_else(|e| e.into_inner()).discard(&replay[..cut]);
        replay.discard(cut);
        // 只在无人连接的回收路径缩容量，给随后的后台输出留一点空间，避免热路径反复分配。
        replay.shrink_to(cap.saturating_add(REPLAY_TRIM_SLACK));
        let total = self.total_out.load(Ordering::Relaxed);
        self.replay_dropped
            .store(total.saturating_sub(replay.len() as u64), Ordering::Relaxed);
    }

    /// 回放缓冲区当前字节数（诊断用）。
    pub fn replay_len(&self) -> usize {
        self.replay
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .len()
    }

    /// 读线程是否应该退出。
    fn shutting_down(&self) -> bool {
        self.shutdown.load(Ordering::Relaxed)
    }

    pub fn is_alive(&self) -> bool {
        self.alive.load(Ordering::Relaxed)
    }

    pub fn accepts_input(&self) -> bool {
        self.is_alive() && !self.draining.load(Ordering::Relaxed)
    }

    pub fn client_count(&self) -> usize {
        self.clients.lock().unwrap_or_else(|e| e.into_inner()).len()
    }

    pub fn size(&self) -> (u16, u16) {
        let size = self.size.lock().unwrap_or_else(|e| e.into_inner());
        (size.cols, size.rows)
    }

    fn exit_info(&self) -> Option<ExitInfo> {
        self.exit.lock().unwrap_or_else(|e| e.into_inner()).clone()
    }

    pub fn touch(&self) {
        *self.last_active.lock().unwrap_or_else(|e| e.into_inner()) = Instant::now();
    }

    pub fn idle_for(&self) -> Duration {
        Instant::now().duration_since(*self.last_active.lock().unwrap_or_else(|e| e.into_inner()))
    }

    /// 取回放缓冲区末尾的一段**纯文本**（去掉 ANSI 控制序列），供 AI 助手当上下文。
    ///
    /// `max_bytes` 限制从缓冲区尾部取多少原始字节（缓冲区里混着大量转义序列，
    /// 直接全取会把提示词撑爆），`max_chars` 再限制最终字符数。
    #[cfg(feature = "ai")]
    pub fn tail_text(&self, max_bytes: usize, max_chars: usize) -> String {
        let raw = {
            let buf = self.replay.lock().unwrap_or_else(|e| e.into_inner());
            let start = buf.len().saturating_sub(max_bytes);
            buf[start..].to_vec()
        };
        let text = strip_ansi(&String::from_utf8_lossy(&raw));
        // 去掉行尾空白，并压掉连续空行，减少无意义的 token
        let mut cleaned = String::with_capacity(text.len());
        let mut blank_run = 0;
        for line in text.lines() {
            let trimmed = line.trim_end();
            if trimmed.trim().is_empty() {
                blank_run += 1;
                if blank_run > 1 {
                    continue;
                }
            } else {
                blank_run = 0;
            }
            cleaned.push_str(trimmed);
            cleaned.push('\n');
        }
        let chars: Vec<char> = cleaned.chars().collect();
        if chars.len() <= max_chars {
            return cleaned;
        }
        chars[chars.len() - max_chars..].iter().collect()
    }

    /// 累计写出的字节数（单调递增，用作输出位置游标）。
    #[cfg(feature = "ai")]
    pub fn output_seq(&self) -> u64 {
        self.total_out.load(Ordering::Relaxed)
    }

    /// 取 `from` 之后新产生的输出（已去 ANSI 的纯文本）。
    ///
    /// 回放缓冲区有上限，太旧的位置会被丢弃，此时返回缓冲区里能拿到的全部。
    #[cfg(feature = "ai")]
    pub fn output_since(&self, from: u64) -> String {
        let replay = self.replay.lock().unwrap_or_else(|e| e.into_inner());
        let dropped = self.replay_dropped.load(Ordering::Relaxed);
        let skip = from.saturating_sub(dropped) as usize;
        if skip >= replay.len() {
            return String::new();
        }
        let slice = &replay[skip..];
        strip_ansi(&String::from_utf8_lossy(slice))
    }

    /// 这条会话是否支持「提示符完成标记」。
    ///
    /// 标记由 `PROMPT_COMMAND` 在**每条命令结束后、提示符显示前**输出，
    /// 因此它比「输出安静了 900ms」可靠得多：命令中途暂停输出（apt、docker
    /// pull、编译）不会被误判成执行完成，`cd` / `export` 这类没有输出的
    /// 命令也不会一直等到超时。
    #[cfg(feature = "ai")]
    pub fn supports_prompt_marker(&self) -> bool {
        shell_is_bash(&self.shell)
    }

    /// 本次会话的提示符标记前缀（不含进程退出码）。
    #[cfg(feature = "ai")]
    pub fn prompt_marker_prefix(&self) -> String {
        prompt_marker_prefix(&self.id)
    }

    /// 标记是否由**本会话的顶层 shell** 产生。
    ///
    /// 嵌套 shell 会继承 `PROMPT_COMMAND`，如果它一启动就发标记，agent 会误以为
    /// `bash` 这条命令已经结束，把下一条命令写进嵌套 shell 里。标记里带 shell 的
    /// `$$`，只接受与 `Session.pid` 一致的那一个。
    #[cfg(feature = "ai")]
    fn marker_owner_matches(&self, pid: Option<u32>) -> bool {
        match (self.pid, pid) {
            (Some(expected), Some(actual)) => expected == actual,
            (None, _) => true,
            (Some(_), None) => false,
        }
    }

    /// 等这条会话回到 shell 提示符，并取回命令输出与退出码。
    ///
    /// 只有观察到顶层 shell 标记才有确定退出码，绝不把输出中途停顿当成执行完成。
    /// `PROMPT_COMMAND` 会在命令结束后输出
    /// `ESC ] 1337 ; nas-webterm-prompt:<会话 id> ; <shell pid> ; <退出码> BEL`，
    /// 这里只认本会话、顶层 shell PID 对应的标记。它是同一 PTY 内的完成
    /// 约定，不是对任意不可信前台程序的认证，不能代替逐步审批。
    ///
    /// 返回 `(输出, 退出码, 是否超时)`。超时时输出只包含已读到的部分；
    /// 调用方必须再发 Ctrl+C，避免下一条命令被正在运行的程序吃掉。
    #[cfg(feature = "ai")]
    pub async fn wait_for_prompt(
        &self,
        from: u64,
        timeout_ms: u64,
    ) -> (String, Option<i32>, bool) {
        let needle = self.prompt_marker_prefix();
        let start = Instant::now();
        // 扫描游标和回放快照必须来自同一次加锁；取第二次快照的长度
        // 会直接跳过两次加锁之间新到的字节。只保留可能未闭合的标记尾部。
        let mut scan_from = from;
        loop {
            tokio::time::sleep(Duration::from_millis(60)).await;
            let found = {
                let replay = self.replay.lock().unwrap_or_else(|e| e.into_inner());
                let dropped = self.replay_dropped.load(Ordering::Relaxed);
                let begin = (scan_from.saturating_sub(dropped) as usize).min(replay.len());
                match scan_prompt(&replay[begin..], needle.as_bytes(), |pid| {
                    self.marker_owner_matches(Some(pid))
                }) {
                    Ok((offset, code)) => {
                        let pos = begin + offset;
                        let start = (from.saturating_sub(dropped) as usize).min(pos);
                        Some((replay[start..pos].to_vec(), code, from < dropped))
                    }
                    Err(offset) => {
                        scan_from = (dropped + (begin + offset) as u64).max(from);
                        None
                    }
                }
            };

            if let Some((bytes, code, clipped)) = found {
                let mut output = strip_ansi(&String::from_utf8_lossy(&bytes));
                if clipped { output.insert_str(0, "…（此前输出已超出终端回放上限）\n"); }
                return (output, Some(code), false);
            }
            if start.elapsed() >= Duration::from_millis(timeout_ms) {
                return (self.output_since(from), None, true);
            }
            // 会话已经结束就不用再等了
            if !self.is_alive() {
                return (self.output_since(from), None, false);
            }
        }
    }

    pub fn info(&self) -> SessionInfo {
        let (cols, rows) = self.size();
        let alt_screen = self.alt.lock().unwrap_or_else(|e| e.into_inner()).modes.entered_at.is_some();
        SessionInfo {
            id: self.id.clone(),
            shell: self.shell.clone(),
            cwd: self.cwd.clone(),
            pid: self.pid,
            cols,
            rows,
            clients: self.client_count(),
            alive: self.is_alive(),
            alt_screen,
            created: self.created.elapsed().as_secs(),
            replay_bytes: self.replay_len(),
        }
    }
}

/// 读取 `/proc/<pid>/stat` 中 comm 之后的字段（comm 里可能有空格/括号，
/// 所以从最后一个 `)` 之后开始切）。
fn proc_stat_field<T: std::str::FromStr>(pid: u32, idx: usize) -> Option<T> {
    process_cleanup::stat_field(&std::fs::read(format!("/proc/{pid}/stat")).ok()?, idx)
}

/// 进程的 /proc starttime（第 22 个字段）。
fn proc_start_time(pid: u32) -> Option<u64> {
    proc_stat_field(pid, 19)
}

/// 进程所在进程组（第 5 个字段）。
fn proc_pgrp(pid: u32) -> Option<i32> {
    proc_stat_field(pid, 2)
}

#[cfg(test)]
/// 进程所属会话 id（第 6 个字段）。
///
/// portable-pty 在 exec 前调了 setsid()，所以 shell 是会话首领，
/// 它的子孙（含前台 TUI、后台作业）默认都继承这个会话 id，
/// 除非它们自己再 setsid。
fn proc_session(pid: u32) -> Option<i32> {
    proc_stat_field(pid, 3)
}

/// 清理上一实例遗留的进程。调用前必须先独占监听地址。
pub fn kill_orphan_processes(instance_tag: &str) -> usize {
    process_cleanup::kill_orphans(instance_tag)
}

/// shell 进程组里还活着的直接子进程（提示符主题工具、命令替换等）。
fn shell_group_children(shell_pgid: u32) -> Vec<(u32, u64)> {
    let path = format!("/proc/{shell_pgid}/task/{shell_pgid}/children");
    let Ok(list) = std::fs::read_to_string(path) else {
        return Vec::new();
    };
    list.split_whitespace()
        .filter_map(|s| s.parse::<u32>().ok())
        .filter(|pid| proc_pgrp(*pid) == Some(shell_pgid as i32))
        .filter_map(|pid| proc_start_time(pid).map(|start| (pid, start)))
        .collect()
}

/// 判断查询时记录的接收者是否仍然可能是当前终端输入的读者。
fn recipient_matches(recipient: &QueryRecipient, current: Option<(i32, u64)>) -> bool {
    let Some((pgid, start)) = current else {
        return false;
    };
    match recipient {
        QueryRecipient::Foreground {
            pgid: want_pgid,
            start: want_start,
        } => *want_pgid == pgid && *want_start == start,
        QueryRecipient::ShellChildren {
            shell_pgid,
            children,
        } => {
            *shell_pgid == pgid
                && children.iter().any(|(pid, want_start)| {
                    proc_start_time(*pid) == Some(*want_start)
                        && proc_pgrp(*pid) == Some(*shell_pgid)
                })
        }
    }
}

/// 日志里展示一小段转义序列内容（不把原始控制字符写进日志文件）。
fn preview_bytes(data: &[u8], max_chars: usize) -> String {
    let text = String::from_utf8_lossy(data);
    let mut out: String = text.chars().take(max_chars).flat_map(|c| c.escape_debug()).collect();
    if text.chars().count() > max_chars {
        out.push('…');
    }
    out
}

/// Created under the sessions lock before PTY spawn. A failed spawn releases
/// its reservation on every return path without holding the map during I/O.
struct PendingSessionSlot<'a>(&'a AtomicUsize);
impl Drop for PendingSessionSlot<'_> {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::Relaxed);
    }
}

pub struct SessionManager {
    cfg: Config,
    sessions: Mutex<HashMap<String, Arc<Session>>>,
    creating: AtomicUsize,
    // Changed and observed under the sessions mutex at admission/publication.
    stopping: AtomicBool,
    seq: AtomicU64,
}

impl SessionManager {
    pub fn new(cfg: Config) -> Arc<Self> {
        Arc::new(SessionManager {
            cfg,
            sessions: Mutex::new(HashMap::new()),
            creating: AtomicUsize::new(0),
            stopping: AtomicBool::new(false),
            seq: AtomicU64::new(0),
        })
    }

    /// 本进程的配置（供测试与诊断使用）
    #[allow(dead_code)]
    pub fn config(&self) -> &Config {
        &self.cfg
    }

    fn next_id(&self) -> String {
        let n = self.seq.fetch_add(1, Ordering::Relaxed) + 1;
        // 128 位随机后缀：会话 id 可以直接用来接管别人的终端（root shell），
        // 32 位随机既容易被枚举，碰撞概率也不再可忽略。
        format!(
            "s{}-{:08x}{:08x}{:08x}{:08x}",
            n,
            random_u32(),
            random_u32(),
            random_u32(),
            random_u32()
        )
    }

    pub fn create(
        &self,
        startup: Option<String>,
        cols: u16,
        rows: u16,
    ) -> Result<Arc<Session>, String> {
        let slot = self.reserve_session()?;
        let id = self.next_id();
        let session = Session::spawn(&self.cfg, id.clone(), cols, rows)?;
        self.publish_session(slot, session.clone())?;
        session.queue_startup(startup);
        crate::log_info!(
            "会话已创建：{} (pid={}, shell={}, {}x{})",
            id,
            session.pid.unwrap_or(0),
            session.shell,
            cols,
            rows
        );
        Ok(session)
    }

    fn reserve_session(&self) -> Result<PendingSessionSlot<'_>, String> {
        // A disconnected shell/TUI is still the user's running job. At quota only
        // reclaim an exited, detached session; reconnecting and newly-created
        // sessions get the same protection as a currently attached tab.
        let (exited, slot) = {
            let mut guard = self.sessions.lock().unwrap_or_else(|e| e.into_inner());
            if self.stopping.load(Ordering::Relaxed) {
                return Err(MANAGER_STOPPED.into());
            }
            let full = guard.len().saturating_add(self.creating.load(Ordering::Relaxed))
                >= self.cfg.max_sessions;
            let exited = if full {
                let id = guard.iter()
                    .find(|(_, s)| !s.is_alive() && s.client_count() == 0)
                    .map(|(id, _)| id.clone())
                    .ok_or_else(|| limit_error(self.cfg.max_sessions))?;
                guard.remove(&id)
            } else {
                None
            };
            // Reserve *before* spawning, not afterwards: rejected concurrent
            // requests must not start a PTY or run its startup command.
            self.creating.fetch_add(1, Ordering::Relaxed);
            (exited, PendingSessionSlot(&self.creating))
        };
        if let Some(s) = exited {
            s.kill();
        }

        Ok(slot)
    }

    fn publish_session(&self, slot: PendingSessionSlot<'_>, session: Arc<Session>) -> Result<(), String> {
        let mut guard = self.sessions.lock().unwrap_or_else(|e| e.into_inner());
        if self.stopping.load(Ordering::Relaxed) {
            // fork/exec happens outside the lock. A shutdown between reserve and
            // publish must reap this child rather than return a live, untracked PTY.
            drop(guard);
            session.kill();
            return Err(MANAGER_STOPPED.into());
        }
        guard.insert(session.id.clone(), session);
        drop(slot);
        Ok(())
    }

    pub fn get(&self, id: &str) -> Option<Arc<Session>> {
        self.sessions
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(id)
            .cloned()
    }

    pub fn list(&self) -> Vec<SessionInfo> {
        let guard = self.sessions.lock().unwrap_or_else(|e| e.into_inner());
        let mut list: Vec<SessionInfo> = guard.values().map(|s| s.info()).collect();
        list.sort_by(|a, b| a.created.cmp(&b.created));
        list
    }

    /// 结束并移除一个会话。
    pub fn kill(&self, id: &str) -> bool {
        let removed = self
            .sessions
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(id);
        match removed {
            Some(s) => {
                s.kill();
                true
            }
            None => false,
        }
    }

    /// 关停服务时结束全部会话。
    ///
    /// 服务收到 SIGTERM 后必须把 PTY 里的 shell 一起收掉，否则会出现两个问题：
    ///   1. shell 变成孤儿进程，继续挂在后台跑；
    ///   2. tokio 运行时析构时要等待所有 spawn_blocking 任务结束，而读写线程
    ///      阻塞在 `input_rx.blocking_recv()` / `reader.read()` 上，永远等不到，
    ///      进程就会卡住不退出，最后被 fnOS 用 SIGKILL 强杀（线上日志里的
    ///      "force killing webterm" 就是这么来的）。
    pub fn kill_all(&self) {
        let sessions: Vec<Arc<Session>> = {
            let mut guard = self.sessions.lock().unwrap_or_else(|e| e.into_inner());
            self.stopping.store(true, Ordering::Relaxed);
            guard.drain().map(|(_, s)| s).collect()
        };
        if sessions.is_empty() {
            return;
        }
        crate::log_info!("正在结束 {} 个会话", sessions.len());
        // 先把所有会话的「首领 pid + 标记」收齐，再只扫描一次 /proc：
        // 否则 32 个会话 × 每次全表扫描，停机要多花好几百毫秒。
        let targets: Vec<_> = sessions.iter().map(|s| s.cleanup_target()).collect();
        for s in &sessions {
            s.shutdown.store(true, Ordering::Relaxed);
            s.alive.store(false, Ordering::Relaxed);
        }
        process_cleanup::kill_sessions(&targets);
        for s in &sessions {
            s.kill_inner(false);
        }
    }

    /// 会话数 / 客户端数 / 回放缓冲总字节数（`/api/healthz` 用，便于排查内存）。
    pub fn stats(&self) -> (usize, usize, usize) {
        let guard = self.sessions.lock().unwrap_or_else(|e| e.into_inner());
        let mut clients = 0usize;
        let mut bytes = 0usize;
        for s in guard.values() {
            clients += s.client_count();
            bytes += s.replay_len();
        }
        (guard.len(), clients, bytes)
    }

    /// 清理已退出且没有客户端连接的会话。
    ///
    /// **不按时间杀会话**：`idle_minutes = 0` 表示永不回收，用户可以把终端连开几天。
    /// 程序已退出且无人连接，或建立后超过宽限期仍从未连接，才会自动清理。
    /// 满额本身绝不会导致仍在运行的会话被挤掉。
    pub fn reap(&self) {
        // 收集要回收的会话，**释放会话表锁之后再 kill**：
        // kill() 现在要扫 /proc 清整棵进程树（几毫秒），
        // 在锁里做会把 /api/sessions、新建会话一起卡住。
        let mut doomed: Vec<(String, Arc<Session>, &'static str)> = Vec::new();
        {
            let mut guard = self.sessions.lock().unwrap_or_else(|e| e.into_inner());

            // 1) 已退出且无人连接的会话：总是回收
            let dead: Vec<String> = guard
                .iter()
                .filter(|(_, s)| !s.is_alive() && s.client_count() == 0)
                .map(|(id, _)| id.clone())
                .collect();
            for id in dead {
                if let Some(s) = guard.remove(&id) {
                    doomed.push((id, s, "exited"));
                }
            }

            // 2) 建好之后从来没有客户端连上来的会话：只可能是异常中断留下的孤儿，
            //    给 5 分钟宽限后直接回收（否则会一直占着 root shell 与回放缓冲）。
            let orphans: Vec<String> = guard
                .iter()
                .filter(|(_, s)| {
                    s.client_count() == 0
                        && !s.ever_attached.load(Ordering::Relaxed)
                        && s.created.elapsed() > ORPHAN_GRACE
                })
                .map(|(id, _)| id.clone())
                .collect();
            for id in orphans {
                if let Some(s) = guard.remove(&id) {
                    doomed.push((id, s, "orphan"));
                }
            }

            // 3) 无人连接的会话：回放缓冲裁回软上限。
            //    没人看的时候没必要为了「以后回放」保留 4MB 的 TUI 完整重绘流，
            //    否则 32 个标签页关掉浏览器后可以默默吃掉上百 MB。
            for s in guard.values() {
                if s.client_count() == 0 {
                    s.trim_replay(REPLAY_CAP);
                }
            }

            // 4) 可选的空闲回收：0 表示永不回收（默认）
            if self.cfg.idle_minutes > 0 {
                let idle_limit = Duration::from_secs(self.cfg.idle_minutes.saturating_mul(60));
                let expired: Vec<String> = guard
                    .iter()
                    .filter(|(_, s)| s.client_count() == 0 && s.idle_for() > idle_limit)
                    .map(|(id, _)| id.clone())
                    .collect();
                for id in expired {
                    if let Some(s) = guard.remove(&id) {
                        doomed.push((id, s, "idle"));
                    }
                }
            }
        }

        for (id, s, why) in doomed {
            match why {
                "idle" => crate::log_info!(
                    "reaped idle session {} ({} min)",
                    id,
                    self.cfg.idle_minutes
                ),
                "orphan" => crate::log_info!("reaped orphan session {} (never attached)", id),
                _ => crate::log_info!("reaped exited session {}", id),
            }
            s.kill();
        }
    }
}

/// 从 portable-pty 的退出状态里取出信号编号。
///
/// portable-pty 0.8 的 `ExitStatus.signal` 是私有字段、没有公开访问器，
/// 只能从 Debug 输出里解析（形如 `ExitStatus { code: 0, signal: Some("SIGKILL") }`）。
/// 拿不到就返回 None —— 只是展示用的信息，拿不到不影响功能。
fn exit_signal(st: &portable_pty::ExitStatus) -> Option<i32> {
    parse_signal_from_debug(&format!("{:?}", st))
}

/// 从 Debug 文本里解析信号名 → 信号编号（拆出来是为了能写单测）。
fn parse_signal_from_debug(dbg: &str) -> Option<i32> {
    let name = dbg
        .split("signal: Some(\"")
        .nth(1)?
        .split('"')
        .next()?
        .to_string();
    let n = name.strip_prefix("SIG")?;
    let num = match n {
        "HUP" => 1,
        "INT" => 2,
        "QUIT" => 3,
        "ILL" => 4,
        "TRAP" => 5,
        "ABRT" | "IOT" => 6,
        "BUS" => 7,
        "FPE" => 8,
        "KILL" => 9,
        "USR1" => 10,
        "SEGV" => 11,
        "USR2" => 12,
        "PIPE" => 13,
        "ALRM" => 14,
        "TERM" => 15,
        "STKFLT" => 16,
        "CHLD" => 17,
        "CONT" => 18,
        "STOP" => 19,
        "TSTP" => 20,
        "TTIN" => 21,
        "TTOU" => 22,
        "URG" => 23,
        "XCPU" => 24,
        "XFSZ" => 25,
        "VTALRM" => 26,
        "PROF" => 27,
        "WINCH" => 28,
        "IO" | "POLL" => 29,
        "PWR" => 30,
        "SYS" => 31,
        _ => return n.parse().ok(),
    };
    Some(num)
}

/// 在字节串中查找子串，返回起始下标。
#[cfg(feature = "ai")]
fn find_bytes(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    if needle.is_empty() || haystack.len() < needle.len() {
        return None;
    }
    haystack.windows(needle.len()).position(|w| w == needle)
}

/// 把回放内容裁到「安全边界」再交给客户端。
///
/// 终端转义序列不能被拦腰截断，否则客户端会解析出错误的状态。
/// 这里按「转义序列边界」裁剪——**不能按最后一个换行裁**：
/// 全屏 TUI 的重绘输出里根本没有换行（全是光标定位），那样会把整段回放
/// 都裁掉，重连后页面就是一片空白。
fn trim_to_safe(buf: &[u8]) -> &[u8] {
    if buf.is_empty() {
        return buf;
    }
    let mut end = buf.len();

    // 1) 尾部若还有半条转义序列，丢掉
    if let Some(esc) = memrchr(0x1b, buf) {
        if sequence_complete(&buf[esc..]) {
            // 序列完整，但结尾可能还带着半个 UTF-8 字符（下面统一处理）
        } else {
            end = esc;
        }
    }

    // 2) 尾部若还有不完整的 UTF-8 字符，也丢掉
    //
    // 注意：这里必须处理「缓冲区尾部全是续字节」的情况。
    // 旧实现先回退到 start，再取 buf[start - 1]——当整段都是续字节时
    // start 会退到 0，buf[start - 1] 直接下溢 panic。
    // release 配置是 panic = "abort"，一次越界就会让整个服务挂掉。
    if end > 0 {
        let (lead_idx, cont) = last_char_span(&buf[..end]);
        if cont > 0 {
            // 尾部是一串续字节
            if lead_idx == 0 {
                // 整段都找不到起始字节：不是合法的 UTF-8，全部丢掉
                end = 0;
            } else {
                let lead = buf[lead_idx - 1];
                let need = utf8_seq_len(lead);
                let have = 1 + cont;
                if need <= 1 {
                    // 前一个字节不是多字节起始：这些续字节是孤儿，丢掉
                    end = lead_idx;
                } else if have < need {
                    // 字符被截断：从它的起始字节开始丢掉
                    end = lead_idx - 1;
                }
                // have >= need：字符完整，保留
            }
        } else {
            // 最后一个字节不是续字节：要么是 ASCII，要么是个孤立的起始字节
            let lead = buf[end - 1];
            let need = utf8_seq_len(lead);
            if need > 1 {
                // 起始字节后面没有续字节：字符被截断，丢掉这个字节
                end -= 1;
            }
        }
    }

    &buf[..end]
}

/// UTF-8 起始字节对应的字符长度；不是合法起始字节返回 0。
fn utf8_seq_len(lead: u8) -> usize {
    match lead {
        0x00..=0x7F => 1,
        0xC2..=0xDF => 2,
        0xE0..=0xEF => 3,
        0xF0..=0xF4 => 4,
        _ => 0,
    }
}

/// 找出缓冲区最后一个字符的起点。
///
/// 返回 (续字节起点, 续字节个数)：
/// - 续字节个数为 0 → 最后一个字节不是续字节（ASCII 或孤立起始字节）；
/// - 续字节起点为 0 → 整段都是续字节，找不到合法起点。
fn last_char_span(buf: &[u8]) -> (usize, usize) {
    let mut i = buf.len();
    let mut cont = 0usize;
    while i > 0 && (buf[i - 1] & 0xC0) == 0x80 {
        i -= 1;
        cont += 1;
    }
    (i, cont)
}

/// 判断一段以 ESC 开头的字节是否是完整的转义序列。
fn sequence_complete(tail: &[u8]) -> bool {
    sequence_end(tail).is_some()
}

/// 找到以 ESC 开头的转义序列的结尾字节下标（相对 tail 的偏移）。
///
/// 找不到结尾说明序列还没写完（跨块了）。
fn sequence_end(tail: &[u8]) -> Option<usize> {
    if tail.len() < 2 {
        return None;
    }
    match tail[1] {
        b'[' => {
            // CSI：以 0x40..=0x7E 结尾
            tail[2..]
                .iter()
                .position(|b| (0x40..=0x7e).contains(b))
                .map(|i| 2 + i)
        }
        b']' => {
            // OSC：以 BEL 或 ST(ESC \) 结尾
            // BEL and ST are alternatives, not priorities: a later OSC's ST
            // must not make trimming discard the text after an earlier BEL.
            memchr2_iter(0x07, 0x1b, &tail[2..]).find_map(|off| {
                let i = off + 2;
                if tail[i] == 0x07 { Some(i) }
                else if tail.get(i + 1) == Some(&b'\\') { Some(i + 1) }
                else { None }
            })
        }
        _ => Some(1), // 两字节的简单序列
    }
}

/// 找一个可以安全裁剪的位置：保证裁剪点不落在一条转义序列中间。
///
/// `from` 是期望的裁剪点。如果它落在某条转义序列中间，就往后推到该序列的
/// 结尾之后。实在判断不出来（返回 None）时由调用方决定退路。
fn safe_cut_point(buf: &[u8], from: usize) -> Option<usize> {
    if from == 0 {
        return Some(0);
    }
    if from >= buf.len() {
        return Some(buf.len());
    }
    // 只在 from 之前的一小段窗口里找 ESC：转义序列都很短，
    // 窗口内没有 ESC 就说明 from 落在普通文本里，可以直接裁。
    const WINDOW: usize = 512;
    let lo = from.saturating_sub(WINDOW);
    let Some(rel) = memrchr(0x1b, &buf[lo..from]) else {
        return Some(from);
    };
    let esc = lo + rel;
    // 这条序列在 from 之前已经结束 → from 是安全的裁剪点
    if sequence_complete(&buf[esc..from]) {
        return Some(from);
    }
    // 序列跨过了 from：把裁剪点推到序列之后
    sequence_end(&buf[esc..]).map(|end| (esc + end + 1).min(buf.len()))
}

fn random_u32() -> u32 {
    use std::io::Read as _;
    let mut buf = [0u8; 4];
    if let Ok(mut f) = std::fs::File::open("/dev/urandom") {
        if f.read_exact(&mut buf).is_ok() {
            return u32::from_le_bytes(buf);
        }
    }
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.subsec_nanos())
        .unwrap_or(0);
    nanos
}

/// 校验 shell 是否可用，依次回退 bash → sh。
pub fn resolve_shell(preferred: &str) -> String {
    let candidates = [
        preferred.to_string(),
        "/bin/bash".to_string(),
        "/usr/bin/bash".to_string(),
        "/bin/sh".to_string(),
    ];
    for c in candidates {
        if !c.is_empty() && std::path::Path::new(&c).is_file() {
            return c;
        }
    }
    "/bin/sh".to_string()
}

/// 校验工作目录：必须是存在且当前进程可进入的目录，否则依次回退。
pub fn resolve_cwd(preferred: &str) -> String {
    if dir_usable(preferred) {
        return preferred.to_string();
    }
    let home = std::env::var("HOME").unwrap_or_default();
    for c in ["/root", home.as_str(), "/tmp", "/"] {
        if dir_usable(c) {
            return c.to_string();
        }
    }
    "/".to_string()
}

/// 目录存在且可进入（读一下就知道有没有权限）。
fn dir_usable(path: &str) -> bool {
    if path.is_empty() {
        return false;
    }
    let p = std::path::Path::new(path);
    if !p.is_dir() {
        return false;
    }
    std::fs::read_dir(p).is_ok()
}

/// 检查启动命令的第一段是否可执行（绝对路径或 PATH 中可找到），仅用于日志提示。
fn command_available(command: &str) -> bool {
    let first = command.split_whitespace().next().unwrap_or("");
    if first == "\"$NAS_WEBTERM_BIN\"" {
        return std::env::current_exe().is_ok();
    }
    if first.is_empty() {
        return false;
    }
    if first.contains('/') {
        return std::path::Path::new(first).is_file();
    }
    const PATH: &str = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";
    PATH.split(':').any(|dir| {
        let candidate = std::path::Path::new(dir).join(first);
        candidate.is_file()
    })
}

/// 终端环境变量：明确 TERM / COLORTERM，让 TUI 程序走真彩色路径。
///
/// 同时写两个内部标记：
/// - `NAS_WEBTERM_APP`：应用名，服务重启时用来清理上次留下的孤儿终端进程；
/// - `NAS_WEBTERM_SESSION`：会话标记，关标签页时用来清整棵进程树。
fn child_env(
    shell: &str,
    cwd: &str,
    app_name: &str,
    marker: &str,
) -> Vec<(String, String)> {
    let home = home_dir();
    let user = current_user();
    let lang = detect_locale();
    #[allow(unused_mut)]
    let mut env = vec![
        ("TERM".into(), "xterm-256color".into()),
        ("COLORTERM".into(), "truecolor".into()),
        ("TERM_PROGRAM".into(), "nas-webterm".into()),
        ("TERM_PROGRAM_VERSION".into(), env!("CARGO_PKG_VERSION").into()),
        ("HOME".into(), home),
        ("USER".into(), user.clone()),
        ("LOGNAME".into(), user),
        ("SHELL".into(), shell.to_string()),
        ("PWD".into(), cwd.to_string()),
        (
            "PATH".into(),
            "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin".into(),
        ),
        (APP_ENV.into(), app_name.to_string()),
        (SESSION_ENV.into(), marker.to_string()),
        ("LANG".into(), lang.clone()),
        ("LC_ALL".into(), lang),
        // less 保留颜色
        ("LESS".into(), "-R".into()),
        ("PAGER".into(), "less".into()),
    ];
    // Absolute path to this exact edition, not a lookup on the login shell's PATH.
    if let Ok(path) = std::env::current_exe() {
        if let Some(path) = path.to_str() {
            env.push(("NAS_WEBTERM_BIN".into(), path.to_owned()));
        }
    }
    env
}

/// 提示符标记前缀。放在这里让创建会话与等待完成两边用同一个格式。
// AI-ONLY-BEGIN prompt-marker-prefix
#[cfg(feature = "ai")]
fn prompt_marker_prefix(session_id: &str) -> String {
    format!("\x1b]1337;nas-webterm-prompt:{};", session_id)
}

/// 找到完整标记时返回位置和退出码；否则返回下次要重新扫描的起点。
/// 即使前缀已经完整，PID、退出码和 BEL 仍可能分散在后续数据块中。
#[cfg(feature = "ai")]
fn scan_prompt(
    bytes: &[u8],
    prefix: &[u8],
    owner_matches: impl Fn(u32) -> bool,
) -> Result<(usize, i32), usize> {
    // 十进制 PID 和退出码即使取整数极值也不会超过 32 字节。
    const MAX_FIELDS: usize = 32;
    let mut search = 0;
    while let Some(rel) = find_bytes(&bytes[search..], prefix) {
        let pos = search + rel;
        search = pos + prefix.len();
        let rest = &bytes[search..];
        let Some(end) = rest.iter().take(MAX_FIELDS + 1).position(|&b| b == 0x07) else {
            if rest.len() <= MAX_FIELDS {
                return Err(pos);
            }
            continue;
        };
        let Ok(fields) = std::str::from_utf8(&rest[..end]) else { continue };
        let Some((pid, code)) = fields.split_once(';') else { continue };
        if let (Ok(pid), Ok(code)) = (pid.parse(), code.parse()) {
            if owner_matches(pid) {
                return Ok((pos, code));
            }
        }
    }
    Err(bytes.len().saturating_sub(prefix.len().saturating_sub(1)))
}

// AI-ONLY-END prompt-marker-prefix

// AI-ONLY-BEGIN prompt-rcfile
/// 写出 bash 的 `--rcfile`：先加载用户自己的 `.bashrc`（提示符、别名、
/// 编程环境都与平时一致），再把完成标记函数插到 `PROMPT_COMMAND` 最前面。
///
/// 为什么不只用环境变量 `PROMPT_COMMAND`：starship / oh-my-posh 以及用户
/// 自己的 `.bashrc` 都会重设它，被覆盖后标记就消失，AI 只能退回「输出安静
/// 900ms」的猜测——apt / docker pull 中途停顿会被误判成命令执行完成，
/// 下一条命令就写进了还在运行的程序里。rcfile 在用户配置**之后**再挂标记，
/// 不会被覆盖。
///
/// 标记函数放在最前面，才能拿到上一条命令真实的退出码（`$?`）。
#[cfg(feature = "ai")]
struct PromptRcfile {
    dir: std::path::PathBuf,
    path: std::path::PathBuf,
}

#[cfg(feature = "ai")]
impl Drop for PromptRcfile {
    fn drop(&mut self) {
        // Only files this session actually created. No prefix-based sweep of
        // shared /tmp, which could delete another user's live Bash rcfile.
        let _ = std::fs::remove_file(&self.path);
        let _ = std::fs::remove_dir(&self.dir);
    }
}

#[cfg(feature = "ai")]
fn write_prompt_rcfile(session_id: &str, identity: Option<&crate::account::Identity>) -> std::io::Result<PromptRcfile> {
    use std::io::Write;
    use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
    use std::os::unix::ffi::OsStringExt;

    // Package TMPDIR may be root-only. A random private /tmp directory is
    // created atomically instead; its visible name MUST NOT contain the
    // bearer session ID. The pinned ordinary account only needs traversal.
    let mut template = b"/tmp/.naswt-rcbox-XXXXXX\0".to_vec();
    let p = unsafe { libc::mkdtemp(template.as_mut_ptr().cast()) };
    if p.is_null() { return Err(std::io::Error::last_os_error()); }
    let dir = std::path::PathBuf::from(std::ffi::OsString::from_vec(template[..template.len()-1].to_vec()));
    let rc = PromptRcfile { path: dir.join(format!(".naswt-rc-{}", session_id)), dir };
    let body = format!(
        r#"# nas-webterm: AI 完成标记（会话 {sid}，勿手改）
if [ -r "$HOME/.bashrc" ]; then
    . "$HOME/.bashrc"
fi
__naswt_mark() {{
    __naswt_ec=$?
    printf '\033]1337;nas-webterm-prompt:{sid};%s;%s\007' "$$" "$__naswt_ec"
}}
case "$(declare -p PROMPT_COMMAND 2>/dev/null)" in
    'declare -a'*) PROMPT_COMMAND=('__naswt_mark' "${{PROMPT_COMMAND[@]}}") ;;
    *) PROMPT_COMMAND="__naswt_mark${{PROMPT_COMMAND:+; $PROMPT_COMMAND}}" ;;
esac
"#,
        sid = session_id
    );
    let mut f = std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(&rc.path)?;
    f.write_all(body.as_bytes())?;
    if let Some(id) = identity {
        id.assign_rcfile(&f)?;
        if id.uid != unsafe { libc::geteuid() } {
            std::fs::set_permissions(&rc.dir, std::fs::Permissions::from_mode(0o711))?;
        }
    }
    Ok(rc)
}
// AI-ONLY-END prompt-rcfile

/// 是否 bash：只有 bash 支持用 PROMPT_COMMAND 注入完成标记。
// AI-ONLY-BEGIN shell-is-bash
#[cfg(feature = "ai")]
fn shell_is_bash(shell: &str) -> bool {
    std::path::Path::new(shell)
        .file_name()
        .and_then(|n| n.to_str())
        .map(|n| n == "bash" || n == "bash.exe")
        .unwrap_or(false)
}
// AI-ONLY-END shell-is-bash

/// 当前进程的用户名（root 时是 root，降权调试时是实际用户）。
fn current_user() -> String {
    for key in ["USER", "LOGNAME"] {
        if let Ok(v) = std::env::var(key) {
            if !v.is_empty() {
                return v;
            }
        }
    }
    let euid = unsafe { libc::geteuid() };
    if euid == 0 {
        "root".to_string()
    } else {
        euid.to_string()
    }
}

fn home_dir() -> String {
    if unsafe { libc::geteuid() } == 0 {
        return "/root".to_string();
    }
    std::env::var("HOME").unwrap_or_else(|_| "/root".to_string())
}

/// 挑一个系统真实支持的 UTF-8 locale，避免中文输出乱码。
fn detect_locale() -> String {
    static LOCALE: std::sync::OnceLock<String> = std::sync::OnceLock::new();
    LOCALE
        .get_or_init(|| {
            let preferred = ["zh_CN.UTF-8", "zh_CN.utf8", "en_US.UTF-8", "C.UTF-8", "C.utf8"];
            let available = std::process::Command::new("locale")
                .arg("-a")
                .output()
                .ok()
                .map(|out| String::from_utf8_lossy(&out.stdout).to_string())
                .unwrap_or_default();
            for p in preferred {
                if available.contains(p) {
                    return p.to_string();
                }
            }
            "C.UTF-8".to_string()
        })
        .clone()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn full_quota_protects_unattached_and_detached_running_jobs() {
        struct Cleanup(Arc<SessionManager>);
        impl Drop for Cleanup { fn drop(&mut self) { self.0.kill_all(); } }
        let mgr = SessionManager::new(Config {
            shell: "/bin/cat".into(), cwd: "/tmp".into(), max_sessions: 1,
            ..Config::default()
        });
        let _cleanup = Cleanup(mgr.clone());
        let job = mgr.create(None, 80, 24).unwrap();
        assert_eq!(mgr.create(None, 80, 24).err(), Some(limit_error(1)));
        let attached = job.attach();
        job.detach(attached.cid);
        mgr.reap();
        assert_eq!(mgr.create(None, 80, 24).err(), Some(limit_error(1)));
        assert!(Arc::ptr_eq(&job, &mgr.get(&job.id).unwrap()));
        assert!(job.is_alive());
        assert!(mgr.kill(&job.id));
        assert!(mgr.create(None, 80, 24).is_ok());
    }

    #[tokio::test]
    async fn full_quota_reuses_a_dead_detached_slot() {
        let mgr = SessionManager::new(Config {
            shell: "/bin/true".into(), cwd: "/tmp".into(), max_sessions: 1,
            ..Config::default()
        });
        let old = mgr.create(None, 80, 24).unwrap();
        tokio::time::timeout(Duration::from_secs(5), async {
            while old.is_alive() {
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        }).await.expect("fixture did not exit");
        let replacement = mgr.create(None, 80, 24).unwrap();
        assert_ne!(replacement.id, old.id);
        assert!(mgr.get(&old.id).is_none());
        mgr.kill_all();
    }

    #[tokio::test]
    async fn concurrent_requests_reserve_the_last_slot_before_spawning() {
        struct Cleanup(Arc<SessionManager>);
        impl Drop for Cleanup { fn drop(&mut self) { self.0.kill_all(); } }
        const COUNT: usize = 8;
        let mgr = SessionManager::new(Config {
            shell: "/bin/cat".into(), cwd: "/tmp".into(), max_sessions: 1,
            ..Config::default()
        });
        let _cleanup = Cleanup(mgr.clone());
        let barrier = Arc::new(std::sync::Barrier::new(COUNT));
        let requests: Vec<_> = (0..COUNT).map(|_| {
            let mgr = mgr.clone();
            let barrier = barrier.clone();
            tokio::task::spawn_blocking(move || {
                barrier.wait();
                mgr.create(None, 80, 24)
            })
        }).collect();
        let mut accepted = 0;
        for request in requests {
            match request.await.unwrap() {
                Ok(_) => accepted += 1,
                Err(e) => assert_eq!(e, limit_error(1)),
            }
        }
        assert_eq!(accepted, 1);
        assert_eq!(mgr.seq.load(Ordering::Relaxed), 1, "only one request reached spawn");
        assert_eq!(mgr.creating.load(Ordering::Relaxed), 0);
    }

    #[tokio::test]
    async fn shutdown_declines_new_sessions_and_reaps_inflight_spawn() {
        let mgr = SessionManager::new(Config {
            shell: "/bin/cat".into(), cwd: "/tmp".into(), ..Config::default()
        });
        let id = mgr.next_id();
        let slot = mgr.reserve_session().unwrap();
        let late = Session::spawn(&mgr.cfg, id.clone(), 80, 24).unwrap();
        let mut late_client = late.attach();
        mgr.kill_all(); // deterministic signal between fork and publication
        assert_eq!(mgr.publish_session(slot, late.clone()).unwrap_err(), MANAGER_STOPPED);
        assert_eq!(mgr.creating.load(Ordering::Relaxed), 0);
        assert!(mgr.get(&id).is_none());
        assert!(!late.accepts_input());
        tokio::time::timeout(Duration::from_secs(5), &mut late_client.exited)
            .await.expect("late PTY child must be reaped").unwrap();
        assert_eq!(mgr.create(None, 80, 24).err().as_deref(), Some(MANAGER_STOPPED));
        assert_eq!(mgr.seq.load(Ordering::Relaxed), 1, "closed manager must not fork");
        mgr.kill_all(); // idempotent after late publication is rejected
    }

    #[tokio::test]
    async fn failed_spawn_releases_reserved_slot() {
        let mgr = SessionManager::new(Config {
            shell: concat!(env!("CARGO_MANIFEST_DIR"), "/Cargo.toml").into(), cwd: "/tmp".into(),
            max_sessions: 1, ..Config::default()
        });
        for _ in 0..2 {
            let error = mgr.create(None, 80, 24).err().expect("fixture must fail");
            assert_ne!(error, limit_error(1));
        }
        assert_eq!(mgr.creating.load(Ordering::Relaxed), 0);
    }

    // AI-ONLY-BEGIN test-agent-foreground
    #[cfg(all(feature = "ai",not(feature = "store")))]
    #[tokio::test]
    async fn agent_foreground_check_does_not_interrupt_a_users_program() {
        struct Cleanup(Arc<Session>);
        impl Drop for Cleanup { fn drop(&mut self) { self.0.kill(); } }
        let cfg = Config { shell: "/bin/bash".into(), cwd: "/tmp".into(), ..Config::default() };
        let session = Session::spawn(&cfg, format!("s-agent-fg-{}", std::process::id()), 80, 24).unwrap();
        let _cleanup = Cleanup(session.clone());
        assert!(session.wait_for_prompt(0, 4000).await.1.is_some());
        assert!(session.top_shell_foreground());
        let original = session.agent_input_state();
        session.write_input(b"# unfinished user text".to_vec()).await.unwrap();
        let partial = session.agent_input_state();
        assert!(partial.partial);
        assert!(session.write_agent_input(b"pwd\r".to_vec(), original.generation, true).await.is_err());
        assert!(session.write_agent_input(b"pwd\r".to_vec(), partial.generation, true).await.is_err());
        let from = session.output_seq();
        session.write_input(b"\r".to_vec()).await.unwrap();  // manual user submitted the harmless comment
        assert!(session.wait_for_prompt(from, 4000).await.1.is_some());
        let from = session.output_seq();
        session.write_input(b"sleep 1\r".to_vec()).await.unwrap();
        tokio::time::timeout(Duration::from_secs(2), async {
            while session.top_shell_foreground() {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        }).await.expect("foreground child not observed");
        assert_eq!(session.wait_for_prompt(from, 4000).await.1, Some(0));
        assert!(session.top_shell_foreground());
    }
    // AI-ONLY-END test-agent-foreground

    #[tokio::test]
    async fn reconnect_snapshot_and_live_stream_do_not_overlap() {
        // No shell commands or application state: a quiet PTY plus numbered fixture lines.
        struct Cleanup(Arc<Session>);
        impl Drop for Cleanup {
            fn drop(&mut self) {
                self.0.kill();
            }
        }
        let cfg = Config {
            shell: "/bin/cat".into(),
            cwd: std::env::temp_dir().to_string_lossy().into_owned(),
            ..Config::default()
        };
        let session = Session::spawn(
            &cfg,
            format!("s-test-replay-{}", std::process::id()),
            80,
            24,
        )
        .unwrap();
        let _cleanup = Cleanup(session.clone());
        let start = Arc::new(std::sync::Barrier::new(2));
        let producer = {
            let session = session.clone();
            let start = start.clone();
            std::thread::spawn(move || {
                start.wait();
                for i in 0..96 {
                    session.push_output(format!("replay-fixture-{i:03}\n").as_bytes());
                    std::thread::yield_now();
                }
            })
        };
        start.wait();
        let mut snapshots = Vec::new();
        for _ in 0..32 {
            snapshots.push(session.attach());
            std::thread::yield_now();
        }
        producer.join().unwrap();
        let expected: Vec<u8> = (0..96)
            .flat_map(|i| format!("replay-fixture-{i:03}\n").into_bytes())
            .collect();
        for mut snapshot in snapshots {
            while let Ok(frame) = snapshot.rx.try_recv() {
                let (kind, payload) = proto::split(&frame.data).unwrap();
                assert_eq!(kind, proto::S_OUTPUT);
                snapshot.replay.extend_from_slice(payload);
            }
            assert_eq!(snapshot.replay, expected, "snapshot/client {}", snapshot.cid);
            session.detach(snapshot.cid);
        }
    }

    #[tokio::test]
    async fn reconnect_keeps_partial_vt_and_utf8_for_the_next_live_frame() {
        let cfg = Config {
            shell: "/bin/cat".into(),
            cwd: std::env::temp_dir().to_string_lossy().into_owned(),
            ..Config::default()
        };
        let session = Session::spawn(
            &cfg,
            format!("s-test-split-{}", std::process::id()),
            80,
            24,
        )
        .unwrap();
        for (head, tail) in [
            (&b"\x1b[31"[..], &b"m"[..]),
            (&b"\xe4\xb8"[..], &b"\xad"[..]),
        ] {
            session.push_output(head);
            let mut snapshot = session.attach();
            let has_head = snapshot.replay.ends_with(head);
            session.push_output(tail);
            let frame = snapshot.rx.try_recv().unwrap();
            session.detach(snapshot.cid);
            if !has_head || proto::split(&frame.data) != Some((proto::S_OUTPUT, tail)) {
                session.kill();
                panic!("replay discarded or duplicated a partial sequence");
            }
        }
        session.kill();
    }

    #[tokio::test]
    async fn reconnect_preserves_first_alternate_entry_and_knows_when_it_was_cut() {
        let cfg = Config {
            shell: "/bin/cat".into(),
            cwd: std::env::temp_dir().to_string_lossy().into_owned(),
            ..Config::default()
        };
        let session = Session::spawn(&cfg, format!("s-test-alt-{}", std::process::id()), 80, 24)
            .unwrap();
        let push = |bytes: &[u8]| session.push_output(bytes);
        // DEC 1047 enters the same alternate buffer. Split the first mode across PTY reads.
        push(b"\x1b[?10");
        push(b"47h");
        push(b"old alternate screen\r\n\x1b[?47h");
        assert_eq!(session.alt.lock().unwrap().modes.entered_at, Some(0));

        session.trim_replay(8);
        // The repeat sequence is still present, but its preceding screen history is not.
        assert_eq!(session.alt.lock().unwrap().modes.entered_at, Some(0));
        assert!(session.replay_dropped.load(Ordering::Relaxed) > 0);
        push(b"new alternate text");
        let attached = session.attach();
        assert!(attached.alt_screen && attached.need_alt_enter);
        session.detach(attached.cid);

        push(b"\x1b[?1047l");
        let attached = session.attach();
        assert!(!attached.alt_screen && !attached.need_alt_enter);
        session.detach(attached.cid);
        session.kill();
    }

    #[tokio::test]
    async fn reconnect_restores_discarded_mouse_modes_before_retained_resets() {
        struct Cleanup(Arc<Session>);
        impl Drop for Cleanup {
            fn drop(&mut self) { self.0.kill(); }
        }
        let cfg = Config { shell: "/bin/cat".into(), cwd: "/tmp".into(), ..Config::default() };
        let session = Session::spawn(&cfg, format!("s-test-wheel-{}", std::process::id()), 80, 24).unwrap();
        let _cleanup = Cleanup(session.clone());
        let push = |data: &[u8]| session.push_output(data);
        push(b"\x1b[?1000;1006h");
        // No per-read 1 MiB memmove: after crossing cap+slack, return to cap,
        // then retain the next PTY chunk without moving the truncation boundary.
        let data = vec![b'x'; READ_BUF];
        for _ in 0..((REPLAY_CAP + REPLAY_TRIM_SLACK) / READ_BUF) {
            push(&data);
        }
        assert_eq!(session.replay_len(), REPLAY_CAP);
        push(b"tail");
        assert_eq!(session.replay_len(), REPLAY_CAP + 4);
        let initial = session.attach();
        assert!(initial.replay.starts_with(b"\x1b[?1000h\x1b[?1006hxxx"));
        assert!(initial.replay.ends_with(b"tail"));
        session.detach(initial.cid);

        // A mode change *inside* the retained suffix must still win. The backend
        // must never append the reconstruction after an incomplete live CSI.
        let suffix = b"\x1b[?1000l\x1b[31";
        push(suffix);
        session.trim_replay(suffix.len());
        let snapshot = session.attach();
        assert_eq!(snapshot.replay, [b"\x1b[?1000h\x1b[?1006h".as_slice(), suffix].concat());
        session.detach(snapshot.cid);
        push(b"m");
        session.trim_replay(1);
        let snapshot = session.attach();
        // Trimming through an already replayed disable must not resurrect tracking.
        assert!(snapshot.replay.starts_with(b"\x1b[?1006h"));
        assert!(!snapshot.replay.windows(6).any(|w| w == b"?1000h"));
        session.detach(snapshot.cid);
    }

    #[tokio::test]
    async fn idle_trim_releases_capacity_even_when_payload_already_fits() {
        let cfg = Config {
            shell: "/bin/cat".into(),
            cwd: std::env::temp_dir().to_string_lossy().into_owned(),
            ..Config::default()
        };
        let session =
            Session::spawn(&cfg, format!("s-test-replay-cap-{}", std::process::id()), 80, 24)
                .unwrap();
        let mut replay = session.replay.lock().unwrap();
        replay.bytes.reserve_exact(REPLAY_HARD_CAP);
        replay.extend_from_slice(b"keep this");
        assert!(replay.bytes.capacity() >= REPLAY_HARD_CAP);
        drop(replay);

        session.trim_replay(REPLAY_CAP);
        let replay = session.replay.lock().unwrap();
        assert_eq!(&replay[..], b"keep this");
        assert!(replay.bytes.capacity() <= REPLAY_CAP + REPLAY_TRIM_SLACK);
        drop(replay);
        session.kill();
    }

    #[tokio::test]
    async fn exit_status_is_not_lost_when_output_queue_is_full() {
        let cfg = Config {
            shell: "/bin/cat".into(),
            cwd: std::env::temp_dir().to_string_lossy().into_owned(),
            ..Config::default()
        };
        let session = Session::spawn(
            &cfg,
            format!("s-test-full-exit-{}", std::process::id()),
            80,
            24,
        )
        .unwrap();
        let mut client = session.attach();
        for _ in 0..CLIENT_QUEUE {
            session.push_output(b"fixture\n");
        }
        session.on_child_exit(ExitInfo {
            code: 23,
            signal: None,
        });
        for _ in 0..CLIENT_QUEUE {
            let frame = client.rx.try_recv().expect("queued output was lost");
            assert_eq!(
                proto::split(&frame.data),
                Some((proto::S_OUTPUT, &b"fixture\n"[..]))
            );
        }
        assert!(matches!(
            client.rx.try_recv(),
            Err(mpsc::error::TryRecvError::Disconnected)
        ));
        assert_eq!(client.exited.try_recv().unwrap().code, 23);

        let mut late = session.attach();
        assert!(matches!(
            late.rx.try_recv(),
            Err(mpsc::error::TryRecvError::Disconnected)
        ));
        assert_eq!(late.exited.try_recv().unwrap().code, 23);
        assert_eq!(late.replay, b"fixture\n".repeat(CLIENT_QUEUE));
        session.kill();
    }

    #[tokio::test]
    async fn client_backpressure_bounds_bytes_while_frame_is_in_flight() {
        let cfg = Config {
            shell: "/bin/cat".into(),
            cwd: std::env::temp_dir().to_string_lossy().into_owned(),
            ..Config::default()
        };
        let session = Session::spawn(
            &cfg,
            format!("s-test-queue-budget-{}", std::process::id()),
            80,
            24,
        )
        .unwrap();
        let mut client = session.attach();
        // 包头加 1 字节，正好填满每个客户端的字节预算。
        let chunk = vec![b'a'; READ_BUF - 1];
        for _ in 0..(CLIENT_QUEUE_BYTES / READ_BUF) {
            session.push_output(&chunk);
        }
        let sending = client
            .rx
            .try_recv()
            .expect("full-budget queue must stay attached");
        assert_eq!(session.client_count(), 1);
        session.push_output(b"over budget");
        assert_eq!(session.client_count(), 0);
        assert!(matches!(
            client.exited.try_recv(),
            Err(oneshot::error::TryRecvError::Closed)
        ));
        drop(sending);
        session.kill();
    }

    #[tokio::test]
    async fn input_budget_covers_writer_queue_and_cancelled_reservations() {
        let (input, mut receiver) = InputQueue::new(2, 8);
        assert!(input.reserve(9).await.is_err());
        input.reserve(8).await.unwrap().send(vec![1; 8]);
        let writing = receiver.recv().await.unwrap();
        // Dequeuing isn't completion; a blocked write must still hold its permits.
        assert_eq!(input.bytes.available_permits(), 0);
        assert!(tokio::time::timeout(Duration::from_millis(10), input.reserve(1)).await.is_err());
        drop(writing);
        let reserved = input.reserve(8).await.unwrap();
        drop(reserved); // e.g. stale manual input generation on the AI path
        assert_eq!(input.bytes.available_permits(), 8);

        input.reserve(1).await.unwrap().send(vec![0]);
        input.reserve(1).await.unwrap().send(vec![0]);
        // A small write waiting on *frame* capacity must give its bytes back on cancellation.
        assert!(tokio::time::timeout(Duration::from_millis(10), input.reserve(5)).await.is_err());
        assert_eq!(input.bytes.available_permits(), 6);
        drop(receiver);
        assert_eq!(input.bytes.available_permits(), 8);
        assert!(input.reserve(8).await.is_err());
        assert_eq!(input.bytes.available_permits(), 8);
    }

    #[test]
    fn alternate_tracker_follows_grouped_modes_and_ris_across_every_split() {
        let start = b"abc\x1b[?25;1049hcontent\x1b[?1047h";
        for split in 0..=start.len() {
            let mut tracker = AltScreenTracker::default();
            tracker.feed(&start[..split], 500);
            tracker.feed(&start[split..], 500 + split as u64);
            assert_eq!(tracker.modes.entered_at, Some(503), "split {split}");
            tracker.feed(b"\x1b[?1006;47l", 500 + start.len() as u64);
            assert_eq!(tracker.modes.entered_at, None);
            tracker.feed(b"\x1b[?1047h\x1bc", 600);
            assert_eq!(tracker.modes.entered_at, None);
        }
    }

    #[test]
    fn query_scanner_handles_fragmented_osc10() {
        let mut scanner = TerminalQueryScanner::new();
        let mut kinds = Vec::new();
        scanner.feed(b"\x1b]1", |k| kinds.push(k));
        scanner.feed(b"0;?\x07", |k| kinds.push(k));
        assert_eq!(kinds, vec![TerminalQueryKind::Osc10]);
    }

    #[test]
    fn query_scanner_handles_osc4_pairs_and_st() {
        let mut scanner = TerminalQueryScanner::new();
        let mut kinds = Vec::new();
        scanner.feed(b"\x1b]4;0;?;15;?\x1b\\", |k| kinds.push(k));
        assert_eq!(
            kinds,
            vec![TerminalQueryKind::Osc4(0), TerminalQueryKind::Osc4(15)]
        );
    }

    #[test]
    fn query_scanner_handles_da_queries() {
        let mut scanner = TerminalQueryScanner::new();
        let mut kinds = Vec::new();
        scanner.feed(b"\x1b[c\x1b[>0c", |k| kinds.push(k));
        assert_eq!(kinds, vec![TerminalQueryKind::Da1, TerminalQueryKind::Da2]);
    }

    #[test]
    fn query_scanner_handles_dsr_and_decrqm() {
        let mut scanner = TerminalQueryScanner::new();
        let mut kinds = Vec::new();
        scanner.feed(b"\x1b[5n\x1b[6n\x1b[?6n\x1b[?25$p\x1b[18t", |k| kinds.push(k));
        assert_eq!(
            kinds,
            vec![
                TerminalQueryKind::DsrStatus,
                TerminalQueryKind::DsrCursor { private: false },
                TerminalQueryKind::DsrCursor { private: true },
                TerminalQueryKind::DecRqm { ansi: false, mode: 25 },
                TerminalQueryKind::WindowChars
            ]
        );
    }

    #[test]
    fn query_scanner_does_not_mistake_response_for_query() {
        let mut scanner = TerminalQueryScanner::new();
        let mut kinds = Vec::new();
        scanner.feed(b"\x1b[?1;2c", |k| kinds.push(k));
        assert!(kinds.is_empty(), "DA 应答不能被当成新查询");
    }

    #[test]
    fn response_parser_handles_da_and_osc_colors() {
        let parts = parse_terminal_response(
            b"\x1b[?1;2c\x1b]10;rgb:cccc/cccc/cccc\x1b\\\x1b]4;0;rgb:0c0c/0c0c/0c0c\x07",
        );
        let kinds: Vec<_> = parts.iter().map(|(k, _)| *k).collect();
        assert_eq!(
            kinds,
            vec![
                TerminalQueryKind::Da1,
                TerminalQueryKind::Osc10,
                TerminalQueryKind::Osc4(0)
            ]
        );
    }

    #[test]
    fn response_parser_handles_secondary_da() {
        let parts = parse_terminal_response(b"\x1b[>0;276;0c");
        assert_eq!(parts.len(), 1);
        assert_eq!(parts[0].0, TerminalQueryKind::Da2);
    }

    #[test]
    fn response_parser_handles_dsr_and_decrqm_and_window_size() {
        let parts = parse_terminal_response(
            b"\x1b[0n\x1b[12;40R\x1b[?13;41R\x1b[?25;2$y\x1b[18;2$y\x1b[8;32;120t",
        );
        let kinds: Vec<_> = parts.iter().map(|(k, _)| *k).collect();
        assert_eq!(
            kinds,
            vec![
                TerminalQueryKind::DsrStatus,
                TerminalQueryKind::DsrCursor { private: false },
                TerminalQueryKind::DsrCursor { private: true },
                TerminalQueryKind::DecRqm { ansi: false, mode: 25 },
                TerminalQueryKind::DecRqm { ansi: true, mode: 18 },
                TerminalQueryKind::WindowChars
            ]
        );
    }

    #[test]
    fn response_parser_rejects_plain_text() {
        assert!(parse_terminal_response(b"rgb:cccc/cccc/cccc").is_empty());
        assert!(parse_terminal_response(b"1;2c").is_empty());
    }

    #[test]
    fn exit_signal_parses_signal_name() {
        // portable-pty 0.8 的 ExitStatus Debug 形态
        let dbg = "ExitStatus { code: 0, signal: Some(\"SIGKILL\") }";
        assert_eq!(parse_signal_from_debug(dbg), Some(9));
        let dbg = "ExitStatus { code: 0, signal: Some(\"SIGTERM\") }";
        assert_eq!(parse_signal_from_debug(dbg), Some(15));
    }

    #[test]
    fn exit_signal_handles_missing_signal() {
        // 正常退出没有信号
        assert_eq!(
            parse_signal_from_debug("ExitStatus { code: 0, signal: None }"),
            None
        );
        // 完全不是这个形态
        assert_eq!(parse_signal_from_debug("whatever"), None);
    }

    #[test]
    fn proc_helpers_read_own_process() {
        // 自己的 pid 一定能读到会话号 / 进程组号
        let pid = std::process::id();
        assert!(proc_session(pid).is_some(), "/proc/self/stat 应能解析出 session");
        assert!(proc_pgrp(pid).is_some(), "/proc/self/stat 应能解析出 pgrp");
        // 不存在的 pid 不能 panic
        assert_eq!(proc_session(4_000_000_000), None);
        assert_eq!(proc_pgrp(4_000_000_000), None);
    }

    #[test]
    fn kill_helpers_are_safe_noops() {
        // 空目标 / 空应用名都不能误杀，也不能 panic
        process_cleanup::kill_sessions(&[]);
        assert_eq!(kill_orphan_processes(""), 0);
        // 不存在的应用名：扫描 /proc 但一个都不匹配
        assert_eq!(kill_orphan_processes("nas-webterm-no-such-app-xyz"), 0);
    }

    #[test]
    fn limit_error_is_detectable() {
        let msg = limit_error(32);
        assert!(is_limit_error(&msg), "应识别为容量错误: {msg}");
        assert!(msg.contains("32"));
        assert!(!is_limit_error("创建 PTY 失败: failed to openpty"));
        assert!(!is_limit_error(""));
    }

    #[test]
    fn trim_keeps_complete_text() {
        let buf = b"hello world".to_vec();
        assert_eq!(trim_to_safe(&buf), buf);
    }

    #[test]
    fn trim_drops_incomplete_escape_sequence() {
        // ESC[2 还没写完 → 整条丢掉
        let buf = b"abc\x1b[2".to_vec();
        assert_eq!(trim_to_safe(&buf), b"abc".to_vec());
    }

    #[test]
    fn trim_drops_incomplete_utf8() {
        // “中”只写了 2 个字节
        let mut buf = b"ok".to_vec();
        buf.extend_from_slice(&[0xE4, 0xB8]);
        assert_eq!(trim_to_safe(&buf), b"ok".to_vec());
    }

    #[test]
    fn trim_drops_lone_lead_byte() {
        let mut buf = b"ok".to_vec();
        buf.push(0xE4);
        assert_eq!(trim_to_safe(&buf), b"ok".to_vec());
    }

    #[test]
    fn trim_does_not_panic_on_continuation_bytes_only() {
        // 旧实现在这里会 buf[start - 1] 下溢 panic（release 下 panic=abort 直接挂服务）
        let buf = vec![0x80u8; 16];
        assert_eq!(trim_to_safe(&buf), Vec::<u8>::new());
    }

    #[test]
    fn trim_keeps_valid_multibyte() {
        let mut buf = b"ok".to_vec();
        buf.extend_from_slice("中".as_bytes());
        assert_eq!(trim_to_safe(&buf), buf);
    }

    #[test]
    fn cut_point_avoids_splitting_sequences() {
        let mut buf = b"abcdefgh".to_vec();
        buf.extend_from_slice(b"\x1b[2J");
        buf.extend_from_slice(b"tail");
        // from 落在 ESC[2J 中间 → 必须推到序列之后
        let cut = safe_cut_point(&buf, 9).unwrap();
        assert_eq!(cut, 12);
        assert!(buf[cut..].starts_with(b"tail"));
    }

    #[test]
    fn osc_cut_stops_at_first_terminator_and_preserves_later_output() {
        let buf = b"a\x1b]0;title\x07keep me\x1b]0;next\x1b\\tail";
        let cut = safe_cut_point(buf, 5).unwrap();
        assert_eq!(&buf[cut..], b"keep me\x1b]0;next\x1b\\tail");
        assert_eq!(sequence_end(b"\x1b]x\x1b\\y\x07"), Some(4));
    }

    #[test]
    fn replay_wrap_keeps_exact_offsets_and_bounds_physical_capacity() {
        let mut ring = ReplayBuffer::default();
        ring.bytes.reserve_exact(128);
        let mut expected = Vec::new();
        for i in 0..1000u16 {
            let data = [i as u8; 7];
            ring.extend_from_slice(&data);
            expected.extend_from_slice(&data);
            if expected.len() > 50 {
                ring.discard(11);
                expected.drain(..11);
            }
            assert_eq!(&ring[..], &expected);
            assert_eq!(ring.bytes.capacity(), 128);
        }
        ring.shrink_to(60);
        assert_eq!(&ring[..], &expected);
        assert!(ring.bytes.capacity() <= 60);
    }

    #[test]
    fn large_replay_discards_compact_before_touching_another_full_window() {
        let mut buf = ReplayBuffer::default();
        buf.bytes.reserve_exact(2 * REPLAY_CAP);
        buf.extend_from_slice(&vec![b'A'; REPLAY_CAP]);
        buf.discard(4 * REPLAY_TRIM_SLACK);
        buf.extend_from_slice(b"B");
        assert_eq!(buf.start, 0);
        assert_eq!(buf.len(), REPLAY_CAP - 4 * REPLAY_TRIM_SLACK + 1);
        assert_eq!(buf.last(), Some(&b'B'));
    }

    #[test]
    fn bulk_query_scan_agrees_across_every_split() {
        let mut bytes = vec![b'x'; 96];
        bytes.extend_from_slice(b"\x1b[6nplain\x1b]11;?\x07more\x1b[0c");
        for split in 0..=bytes.len() {
            let mut scanner = TerminalQueryScanner::new();
            let mut kinds = Vec::new();
            scanner.feed(&bytes[..split], |k| kinds.push(k));
            scanner.feed(&bytes[split..], |k| kinds.push(k));
            assert_eq!(kinds, [TerminalQueryKind::DsrCursor { private: false },
                TerminalQueryKind::Osc11, TerminalQueryKind::Da1], "split {split}");
        }
    }

    #[tokio::test]
    async fn sustained_output_reconnect_retains_exact_suffix() {
        // Repeatable producer-side benchmark. Ordinary tests process 8 MiB;
        // opt into up to 1 GiB without changing the scenario or its assertions.
        let mib = std::env::var("NWT_REPLAY_BENCH_MIB").ok().and_then(|s| s.parse::<usize>().ok())
            .unwrap_or(8).clamp(8, 1024);
        for color in [false, true] {
            let cfg = Config { shell: "/bin/cat".into(), cwd: "/tmp".into(), ..Config::default() };
            let s = Session::spawn(&cfg, format!("s-test-bulk-{}-{color}", std::process::id()), 80, 24).unwrap();
            let mut chunk = vec![b'X'; 4096];
            for (i, line) in chunk.chunks_exact_mut(128).enumerate() {
                if color { line[..5].copy_from_slice(b"\x1b[36m"); }
                line[6] = b'A' + (i % 26) as u8;
                if color { line[122..126].copy_from_slice(b"\x1b[0m"); }
                line[126..].copy_from_slice(b"\r\n");
            }
            let chunks = mib * 1024 * 1024 / chunk.len();
            let start = Instant::now();
            for _ in 0..chunks { s.push_output(std::hint::black_box(&chunk)); }
            let elapsed = start.elapsed();
            if std::env::var_os("NWT_REPLAY_BENCH_MIB").is_some() {
                eprintln!("replay-ingest color={color} payload_mib={mib} elapsed_us={}", elapsed.as_micros());
            }
            let attached = s.attach();
            let retained = attached.replay.len();
            assert!((REPLAY_CAP..=REPLAY_CAP + REPLAY_TRIM_SLACK).contains(&retained));
            let skip = (chunks * chunk.len() - retained) % chunk.len();
            let expected: Vec<u8> = chunk.iter().copied().cycle().skip(skip).take(retained).collect();
            assert_eq!(attached.replay, expected);
            s.kill();
        }
    }

    #[test]
    fn cut_point_plain_text_is_unchanged() {
        let buf = b"abcdefghij".to_vec();
        assert_eq!(safe_cut_point(&buf, 4).unwrap(), 4);
    }

    #[test]
    fn sequence_end_detects_csi_and_osc() {
        assert_eq!(sequence_end(b"\x1b[2J"), Some(3));
        assert_eq!(sequence_end(b"\x1b[?"), None);
        assert_eq!(sequence_end(b"\x1b]0;title\x07"), Some(9));
        // OSC 以 ST(ESC \) 结尾：最后一个字节是 '\'（下标 10）
        assert_eq!(sequence_end(b"\x1b]0;title\x1b\\"), Some(10));
    }

    #[test]
    fn trim_drops_orphan_continuation_bytes() {
        // 'k' 后面跟了一个没有起始字节的续字节 → 孤儿字节丢掉
        let mut buf = b"ok".to_vec();
        buf.push(0x80);
        assert_eq!(trim_to_safe(&buf), b"ok".to_vec());
    }
}

/// 去掉终端输出里的 ANSI 转义序列，只留可见文本。
///
/// 处理 CSI（`ESC [ ... 终止字节`）、OSC（`ESC ] ... BEL/ST`）以及两字节转义。
/// 不完整的序列（缓冲区截断导致）一并丢掉，免得把半个序列当正文。
#[cfg(feature = "ai")]
pub fn strip_ansi(input: &str) -> String {
    let bytes = input.as_bytes();
    // 按字节收集可见内容，最后统一按 UTF-8 解码。
    //
    // 不能把每个字节 `b as char` 直接 push 进 String：那会把 UTF-8 的
    // 多字节序列（中文、emoji）拆成一个个 U+00XX 字符，终端里看到的
    // 中文到了 AI 上下文里就成了乱码（"中" 变成 "ä¸"）。
    let mut out: Vec<u8> = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        let b = bytes[i];
        if b != 0x1b {
            // 控制字符直接丢（保留 \n 与 \t，\r 交给 lines() 处理）
            if b < 0x20 && b != b'\n' && b != b'\t' && b != b'\r' {
                i += 1;
                continue;
            }
            out.push(b);
            i += 1;
            continue;
        }
        // ESC 序列
        i += 1;
        if i >= bytes.len() {
            break;
        }
        match bytes[i] {
            b'[' => {
                // CSI：吃掉参数字节直到遇到终止字节（0x40..=0x7e）
                i += 1;
                while i < bytes.len() {
                    let c = bytes[i];
                    i += 1;
                    if (0x40..=0x7e).contains(&c) {
                        break;
                    }
                }
            }
            b']' => {
                // OSC：直到 BEL 或 ST（ESC \\）
                i += 1;
                while i < bytes.len() {
                    if bytes[i] == 0x07 {
                        i += 1;
                        break;
                    }
                    if bytes[i] == 0x1b && i + 1 < bytes.len() && bytes[i + 1] == b'\\' {
                        i += 2;
                        break;
                    }
                    i += 1;
                }
            }
            b'(' | b')' | b'*' | b'+' => {
                // 字符集选择，后面跟一个字符
                i = (i + 2).min(bytes.len());
            }
            _ => {
                // 其余两字节转义
                i += 1;
            }
        }
    }
    // 删掉控制字符/转义序列后，剩下的字节仍可能留下被截断的 UTF-8 片段
    // （回放缓冲区按字节裁剪时发生过），用 lossy 解码保证不 panic。
    String::from_utf8_lossy(&out).into_owned()
}

#[cfg(all(test, feature = "ai"))]
mod ansi_tests {
    use super::strip_ansi;

    #[test]
    fn removes_csi_sequences() {
        assert_eq!(strip_ansi("\x1b[31mred\x1b[0m"), "red");
        assert_eq!(strip_ansi("\x1b[2J\x1b[Hclear"), "clear");
    }

    #[test]
    fn removes_osc_sequences() {
        assert_eq!(strip_ansi("\x1b]0;title\x07after"), "after");
        assert_eq!(strip_ansi("\x1b]8;;http://x\x1b\\link"), "link");
    }

    #[test]
    fn keeps_plain_text_and_newlines() {
        assert_eq!(strip_ansi("a\nb\tc"), "a\nb\tc");
    }

    #[test]
    fn drops_truncated_sequence() {
        // 缓冲区截断留下的半个 CSI：不能当成正文输出
        assert_eq!(strip_ansi("ok\x1b[38;5"), "ok");
    }

    #[test]
    fn keeps_non_ascii_bytes_intact() {
        // 旧实现用 `b as char` 逐字节拼字符串，会把 UTF-8 多字节序列拆成
        // Latin-1 字符：终端里的「中文」进到 AI 上下文就成了乱码。
        assert_eq!(strip_ansi("\x1b[32m中文输出\x1b[0m"), "中文输出");
        assert_eq!(strip_ansi("磁盘 🚀 正常"), "磁盘 🚀 正常");
        // 与 ASCII、转义混排也一样
        assert_eq!(
            strip_ansi("\x1b[1m总用量\x1b[0m: 12G\r\n"),
            "总用量: 12G\r\n"
        );
    }

    #[test]
    fn drops_orphan_control_bytes() {
        // 保留 \n / \t / \r，其它 C0 控制字符丢掉
        assert_eq!(strip_ansi("a\x00b\x07c"), "abc");
        assert_eq!(strip_ansi("a\tb\nc\r"), "a\tb\nc\r");
    }
}

#[cfg(all(test, feature = "ai"))]
mod prompt_rcfile_tests {
    use super::write_prompt_rcfile;

    #[test]
    fn prompt_scan_resumes_across_every_split_and_ignores_other_owner() {
        let prefix = super::prompt_marker_prefix("session");
        let old = format!("{prefix}21;0\x07");
        let output = format!("{old}output{prefix}99;1\x07");
        let bytes = format!("{output}{prefix}21;2\x07");
        // 模拟轮询时数据只到达一部分；绝不读取 from 之前的旧标记。
        for split in old.len()..bytes.len() {
            let resume = super::scan_prompt(
                &bytes.as_bytes()[old.len()..split], prefix.as_bytes(), |pid| pid == 21,
            ).unwrap_err() + old.len();
            let (offset, code) = super::scan_prompt(
                &bytes.as_bytes()[resume..], prefix.as_bytes(), |pid| pid == 21,
            ).unwrap();
            assert_eq!((resume + offset, code), (output.len(), 2), "split={split}");
        }
    }

    #[test]
    fn rcfile_loads_user_bashrc_and_prepends_marker() {
        let sid = format!("s-test-rc-{}", std::process::id());
        let rc = write_prompt_rcfile(&sid, None).expect("应该能写出 rcfile");
        let path = rc.path.clone();
        let dir = rc.dir.clone();
        assert!(!dir.to_string_lossy().contains(&sid));
        let body = std::fs::read_to_string(&path).expect("读回 rcfile");
        // 用户自己的 bashrc 要先加载（提示符主题、别名、环境都不能丢）
        assert!(
            body.contains(r#"if [ -r "$HOME/.bashrc" ]; then"#),
            "缺少 .bashrc 加载: {body}"
        );
        // 标记格式必须与 prompt_marker_prefix 完全一致
        assert!(
            body.contains("nas-webterm-prompt:s-test-rc-"),
            "标记前缀不一致: {body}"
        );
        // 标记要插在 PROMPT_COMMAND 最前面（才能拿到上一条命令的退出码），
        // 并且兼容数组形式的 PROMPT_COMMAND（bash 5.1+）
        assert!(body.contains(
            r#"PROMPT_COMMAND="__naswt_mark${PROMPT_COMMAND:+; $PROMPT_COMMAND}""#
        ));
        assert!(body.contains(r#"PROMPT_COMMAND=('__naswt_mark' "${PROMPT_COMMAND[@]}")"#));
        // rcfile 在 /tmp 里，权限收紧
        use std::os::unix::fs::PermissionsExt;
        let mode = std::fs::metadata(&path)
            .expect("stat rcfile")
            .permissions()
            .mode();
        assert_eq!(mode & 0o777, 0o600, "rcfile 权限应为 0600: {mode:o}");

        let dir_mode = std::fs::metadata(&dir).expect("stat directory").permissions().mode();
        assert_eq!(dir_mode & 0o777, 0o700, "private rcfile directory");
        let other = write_prompt_rcfile(&sid, None).expect("independent rcfile");
        assert_ne!(dir, other.dir);
        drop(rc);
        assert!(!path.exists() && !dir.exists(), "会话结束后 rcfile 与其目录应被删除");
        assert!(other.path.exists(), "独立实例的脚本不应被删除");
    }
}
