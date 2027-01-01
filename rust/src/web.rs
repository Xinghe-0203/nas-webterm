//! HTTP / WebSocket 层：静态资源、REST 接口、终端数据通道。

use std::path::{Component, Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use axum::body::Bytes;
use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::extract::{Query, State};
use axum::http::{header, HeaderValue, StatusCode, Uri};
use axum::middleware::{self, Next};
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use axum::Router;
use serde::Deserialize;

use crate::config::Config;
use crate::proto;
use crate::session::{self, Session, SessionManager};

/// 网关心跳间隔：必须小于 nginx `proxy_read_timeout 300s`，否则空闲终端会被网关掐断。
const HEARTBEAT: Duration = Duration::from_secs(20);

/// 单次 WebSocket 发送的超时。
///
/// 对端不读（手机锁屏、网络半断、TCP 背压）时 `send()` 会一直挂起，
/// 那条连接就会永远占着一个 Session 引用 + 一条输出队列（最多 4MB）。
/// 超时后直接断开，交给前端重连 + 回放。
const WS_SEND_TIMEOUT: Duration = Duration::from_secs(15);

/// 单帧 / 单条消息的大小上限。
///
/// 终端输入都是按键或粘贴文本，2MB 已经非常宽裕；不设上限的话
/// 一个恶意 WebSocket 帧就能让进程分配 64MB（axum 默认值）。
const WS_MAX_MESSAGE: usize = 2 * 1024 * 1024;

/// 回放分片大小：单帧不能太大，否则前端的待发队列（1MB 上限）会整帧丢弃。
const REPLAY_CHUNK_SIZE: usize = 64 * 1024;

/// 终端尺寸上限：防止畸形客户端把 PTY 设成几千列，把 TUI 渲染拖垮。
const MAX_COLS: u16 = session::MAX_COLS;
const MAX_ROWS: u16 = session::MAX_ROWS;

pub struct AppState {
    pub browser_proof: String,
    pub mgr: Arc<SessionManager>,
    pub cfg: Config,
    /// 进程启动时刻：用于 `/api/healthz` 返回真实的运行时长（秒）。
    pub started_at: std::time::Instant,
    // AI-ONLY-BEGIN appstate-ai
    /// AI 助手配置（API Key 只存在后端，接口返回掩码）。
    ///
    /// 普通版编译时没有 `feature = "ai"`，这个字段连同相关代码都不存在。
    #[cfg(feature = "ai")]
    pub ai: Arc<crate::ai::AiStore>,
    /// 进行中的 agent 任务（终端内 AI 模式）
    #[cfg(feature = "ai")]
    pub agents: Arc<crate::ai::agent::AgentStore>,
    // AI-ONLY-END appstate-ai
}

impl AppState {
    fn base_raw(&self) -> String {
        format!("{}/", self.cfg.gateway_prefix)
    }
}

pub fn router(state: Arc<AppState>) -> Router {
    // 网关把完整路径 `/app/<appname>/...` 转发过来，因此路由直接按带前缀的路径注册。
    // （axum 的 Router::layer 在路由匹配之后才执行中间件，无法用来剥离前缀。）
    let prefix = state.cfg.gateway_prefix.clone();
    // 健康检查不进管理员校验：监控/排障脚本（以及 README 里的 curl 示例）
    // 不带网关注入的 X-Trim-Isadmin 头。它只暴露版本、会话计数与内存，
    // 而且 socket 是 0600 —— 能连上的本来只有 root/网关。
    let public = Router::new().route(&format!("{}/api/healthz", prefix), get(healthz));
    let api = Router::new()
        .route(&format!("{}/api/browser-proof", prefix), get(browser_proof))
        .route(&format!("{}/api/config", prefix), get(app_config))
        .route(
            &format!("{}/api/sessions", prefix),
            get(list_sessions).post(create_session),
        )
        .route(
            &format!("{}/api/sessions/{{id}}", prefix),
            axum::routing::delete(kill_session),
        )
        .route(&format!("{}/api/ws", prefix), get(ws_handler));
    // AI-ONLY-BEGIN ai-routes
    // AI 路由：普通版编译时这段代码不存在；AI 版也可能被 --no-ai 关掉
    #[cfg(feature = "ai")]
    let api = if state.cfg.no_ai {
        api
    } else {
        crate::ai::routes::register_routes(api, state.clone(), &prefix)
    };
    // AI-ONLY-END ai-routes
    // The store launcher has a dedicated readiness pipe; it never needs a public
    // health feed. Keep the legacy local-only monitoring contract for sideloads.
    #[cfg(feature = "store")]
    let (public, api) = (Router::new(), api.merge(public));
    let api = api.layer(middleware::from_fn_with_state(
        state.clone(),
        admin_guard,
    ));

    Router::new()
        .merge(public)
        .merge(api)
        .fallback(static_handler)
        .layer(middleware::from_fn(security_headers))
        .with_state(state)
}

/// A per-process secret for older browsers and cleartext LAN WebSockets. Never
/// include it in URLs, logs, static HTML, response headers or public health data.
pub fn new_browser_proof() -> std::io::Result<String> {
    use std::io::Read;
    let mut buf = [0u8; 32];
    std::fs::File::open("/dev/urandom")?.read_exact(&mut buf)?;
    Ok(buf.iter().map(|v| format!("{v:02x}")).collect())
}

async fn browser_proof(State(state): State<Arc<AppState>>, headers: axum::http::HeaderMap) -> Response {
    // Not a simple HTML request: foreign origins cannot set this header with
    // browser JS unless an explicit CORS preflight succeeds; this app has no CORS.
    if headers.get("x-nas-webterm-client").map(|h| h.as_bytes()) != Some(b"1") {
        return StatusCode::FORBIDDEN.into_response();
    }
    axum::Json(serde_json::json!({"proof":state.browser_proof})).into_response()
}

fn browser_origin_allowed(headers: &axum::http::HeaderMap, development: bool, ws: bool, proof: &str) -> bool {
    for key in ["origin", "sec-fetch-site", "host", "x-nas-webterm-client", "sec-websocket-protocol"] {
        if headers.get_all(key).iter().count() > 1 { return false; }
    }
    let site = headers.get("sec-fetch-site").map(|v| v.as_bytes());
    if matches!(site, Some(v) if v != b"same-origin" && v != b"none") { return false; }
    let Some(origin) = headers.get(header::ORIGIN) else {
        return true; // Native Unix tools still require a trusted administrator marker.
    };
    let Ok(origin) = origin.to_str() else { return false };
    let Ok(uri) = origin.parse::<Uri>() else { return false };
    let Some(authority) = uri.authority() else { return false };
    if !matches!(uri.scheme_str(), Some("http" | "https")) || authority.as_str().contains('@')
        || uri.path_and_query().is_some_and(|p| p.as_str() != "/") { return false; }
    if site == Some(b"same-origin") { return true; } // Host may be rewritten by fnOS.
    if development {
        return uri.scheme_str() == Some("http") && headers.get(header::HOST).and_then(|h| h.to_str().ok())
            .is_some_and(|h| h.eq_ignore_ascii_case(authority.as_str()));
    }
    // The Unix listener has no public scheme/authority; do not guess or trust
    // arbitrary forwarded headers. Browser SOP proves access for the fallbacks.
    if ws {
        let Some(protocols) = headers.get("sec-websocket-protocol").and_then(|h|h.to_str().ok()) else { return false };
        let mut fields = protocols.split(',').map(str::trim);
        fields.next() == Some("nas-webterm.v1") && fields.next().and_then(|v| v.strip_prefix("nwt.")) == Some(proof)
            && fields.next().is_none()
    } else {
        headers.get("x-nas-webterm-client").map(|h| h.as_bytes()) == Some(b"1")
    }
}

/// 拒绝跨站/同站不同源的浏览器访问（包括 WebSocket 握手），并始终
/// 在生产 Unix socket 上要求飞牛网关提供单一、明确的管理员标记。
pub async fn admin_guard(State(state): State<Arc<AppState>>, req: axum::extract::Request, next: Next) -> Response {
    let headers = req.headers();
    if !browser_origin_allowed(headers, state.cfg.dev_addr.is_some(), req.uri().path().ends_with("/api/ws"), &state.browser_proof) {
        return (
            StatusCode::FORBIDDEN,
            axum::Json(serde_json::json!({"ok": false, "error": "拒绝跨来源终端请求"})),
        ).into_response();
    }
    let is_admin = headers.get("x-trim-isadmin");
    let allowed = headers.get_all("x-trim-isadmin").iter().count() <= 1
        && match is_admin {
            Some(v) => v.as_bytes().eq_ignore_ascii_case(b"true") || v.as_bytes() == b"1",
            None => state.cfg.dev_addr.is_some() && !state.cfg.require_admin,
        };

    if !allowed {
        // 用户名和原始头值可能含敏感信息，不写入日志。
        crate::log_warn!("拒绝请求：未通过管理员身份校验");
        let hint = if is_admin.is_some() {
            "当前账号未获管理员授权"
        } else {
            "飞牛网关未注入管理员标记；请通过飞牛管理员桌面入口访问并检查网关"
        };
        return (
            StatusCode::FORBIDDEN,
            axum::Json(serde_json::json!({
                "ok": false,
                "error": "需要管理员权限才能使用 Web 终端",
                "hint": hint
            })),
        ).into_response();
    }
    let mut response = next.run(req).await;
    response.headers_mut().insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    response
}

/// 首页只从同源模块加载脚本，无需为每个 HTTP / WebSocket 请求生成 nonce。
async fn security_headers(req: axum::extract::Request, next: Next) -> Response {
    let mut res = next.run(req).await;
    let headers = res.headers_mut();
    headers.insert(
        header::CONTENT_SECURITY_POLICY,
        HeaderValue::from_static(
            "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; \
             script-src 'self'; connect-src 'self'; font-src 'self' data:; \
             frame-ancestors 'self'; base-uri 'self'; object-src 'none'; form-action 'self'",
        ),
    );
    headers.insert(
        header::X_FRAME_OPTIONS,
        HeaderValue::from_static("SAMEORIGIN"),
    );
    headers.insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    headers.insert(
        header::REFERRER_POLICY,
        HeaderValue::from_static("no-referrer"),
    );
    res
}

async fn healthz(State(state): State<Arc<AppState>>) -> Response {
    let (sessions, clients, replay_bytes) = state.mgr.stats();
    axum::Json(serde_json::json!({
        "ok": true,
        "data": {
            "version": state.cfg.version,
            "app": state.cfg.app_name,
            "pid": std::process::id(),
            // 运行时长（秒）：进程启动至今。
            // 之前这里误用了 Unix 时间戳（1.7e9 量级），语义完全不对。
            "uptime": state.started_at.elapsed().as_secs(),
            // 下面的字段用于排查「后台挂着不关会不会吃内存」：
            // 会话数、WS 客户端数、所有会话回放缓冲的总字节数、进程 RSS。
            "sessions": sessions,
            "clients": clients,
            "replayBytes": replay_bytes,
            "rssKb": rss_kb(),
        }
    }))
    .into_response()
}

/// 当前进程的常驻内存（KB）。读 `/proc/self/statm` 的第二列（单位是页）。
fn rss_kb() -> u64 {
    let page = unsafe { libc::sysconf(libc::_SC_PAGESIZE) };
    let page = if page > 0 { page as u64 } else { 4096 };
    std::fs::read_to_string("/proc/self/statm")
        .ok()
        .and_then(|s| s.split_whitespace().nth(1).and_then(|v| v.parse::<u64>().ok()))
        .map(|pages| pages * page / 1024)
        .unwrap_or(0)
}

async fn app_config(State(state): State<Arc<AppState>>) -> Response {
    axum::Json(serde_json::json!({
        "ok": true,
        "data": {
            "appName": state.cfg.app_name,
            "displayName": state.cfg.display_name,
            "executionProfile": crate::config::profile(),
            "workspaceAttach": !cfg!(feature = "store"),
            "aiPolicy": crate::config::ai_policy(),
            "workspaceSocket": crate::workspace::socket_label(),
            "version": state.cfg.version,
            "terminalAccount": state.cfg.terminal_identity.as_ref().map(|a| &a.name),
            "terminalUid": state.cfg.terminal_identity.as_ref().map(|a| a.uid),
            "shell": state.cfg.shell,
            "cwd": state.cfg.cwd,
            "startupCommand": state.cfg.startup_command,
            "idleMinutes": state.cfg.idle_minutes,
            "maxSessions": state.cfg.max_sessions,
            "base": state.base_raw(),
            // 普通版为 false；AI 版被 --no-ai 关掉时也为 false。
            // 前端据此完全不渲染 AI 面板与相关入口。
            "aiEnabled": crate::config::AI_FEATURE && !state.cfg.no_ai,
        }
    }))
    .into_response()
}

async fn list_sessions(State(state): State<Arc<AppState>>) -> Response {
    axum::Json(serde_json::json!({
        "ok": true,
        "data": state.mgr.list(),
    }))
    .into_response()
}

#[derive(Debug, Deserialize)]
struct CreateBody {
    cmd: Option<String>,
    cols: Option<u16>,
    rows: Option<u16>,
}

async fn create_session(
    State(state): State<Arc<AppState>>,
    body: Option<axum::Json<CreateBody>>,
) -> Response {
    let payload = body.map(|axum::Json(b)| b).unwrap_or(CreateBody {
        cmd: None,
        cols: None,
        rows: None,
    });
    // 创建 PTY 要 openpty + fork/exec，是同步且可能几十毫秒的操作。
    // 放在 async handler 里会占住 tokio worker（同一时刻其它标签页的输出转发、
    // 心跳、静态资源请求都会被拖慢），所以挪到阻塞线程池里做。
    let mgr = state.mgr.clone();
    let cols = payload.cols.unwrap_or(120).clamp(2, MAX_COLS);
    let rows = payload.rows.unwrap_or(32).clamp(2, MAX_ROWS);
    let created = tokio::task::spawn_blocking(move || mgr.create(payload.cmd, cols, rows))
        .await
        .unwrap_or_else(|e| Err(format!("创建会话失败: {}", e)));
    match created {
        Ok(session) => axum::Json(serde_json::json!({
            "ok": true,
            "data": session.info(),
        }))
        .into_response(),
        Err(e) => {
            // 会话数达上限是可预期的业务状态，用 429 表达；
            // 前端据此提示用户「先关掉一个标签页」，而不是当成故障无限重试。
            let (status, code) = if e == session::MANAGER_STOPPED {
                (StatusCode::SERVICE_UNAVAILABLE, "server_stopping")
            } else if session::is_limit_error(&e) {
                (StatusCode::TOO_MANY_REQUESTS, "session_limit")
            } else {
                (StatusCode::INTERNAL_SERVER_ERROR, "internal_error")
            };
            crate::log_warn!("创建会话失败: {}", e);
            (
                status,
                axum::Json(serde_json::json!({"ok": false, "error": e, "code": code})),
            )
                .into_response()
        }
    }
}

async fn kill_session(
    State(state): State<Arc<AppState>>,
    axum::extract::Path(id): axum::extract::Path<String>,
) -> Response {
    // Process-tree collection walks /proc and waits on PTY resources. Do not
    // stall unrelated clients' input/output and heartbeat on a Tokio worker.
    let mgr = state.mgr.clone();
    let target = id.clone();
    let ok = match tokio::task::spawn_blocking(move || mgr.kill(&target)).await {
        Ok(ok) => ok,
        Err(e) => {
            crate::log_warn!("结束会话的后台任务失败: {}", e);
            return (StatusCode::INTERNAL_SERVER_ERROR,
                axum::Json(serde_json::json!({"ok": false, "code": "internal_error", "error": "结束会话失败"})))
                .into_response();
        }
    };
    if ok {
        axum::Json(serde_json::json!({"ok": true, "data": {"id": id}})).into_response()
    } else {
        // 会话不存在：明确返回 404，调用方才能区分「删掉了」和「本来就没有」。
        // （前端关闭标签页时会忽略这个错误，不影响使用。）
        (
            StatusCode::NOT_FOUND,
            axum::Json(serde_json::json!({
                "ok": false,
                "error": "会话不存在",
                "code": "not_found",
                "data": {"id": id},
            })),
        )
            .into_response()
    }
}

#[derive(Debug, Deserialize)]
struct WsQuery {
    sid: Option<String>,
    cols: Option<u16>,
    rows: Option<u16>,
    cmd: Option<String>,
    #[serde(default)]
    shell_only: bool,
}

impl WsQuery {
    /// An explicitly blank shell must not inherit the administrator's startup
    /// command. This decision is only used by the new-session path.
    fn startup_command(&self, configured: &str) -> Option<String> {
        if self.shell_only {
            return None;
        }
        self.cmd.as_deref().filter(|c| !c.trim().is_empty())
            .or_else(|| (!configured.trim().is_empty()).then_some(configured))
            .map(str::to_owned)
    }
}

/// WebSocket 升级：建立终端数据通道。
async fn ws_handler(
    ws: WebSocketUpgrade,
    State(state): State<Arc<AppState>>,
    Query(query): Query<WsQuery>,
) -> Response {
    let ws = ws
        .protocols(["nas-webterm.v1"]) // Only echo the public protocol, never the proof.
        .max_message_size(WS_MAX_MESSAGE)
        .max_frame_size(WS_MAX_MESSAGE);
    let cols = query.cols.unwrap_or(120).clamp(2, MAX_COLS);
    let rows = query.rows.unwrap_or(32).clamp(2, MAX_ROWS);

    // 有 sid 就复用已有会话；刚退出且尚未回收的会话也能回放最终输出。
    let session = match query.sid.as_deref().and_then(|id| state.mgr.get(id)) {
        Some(s) => s,
        _ if query.sid.is_some() => {
            return ws.on_upgrade(|mut socket| async move {
                let message = serde_json::json!({"code": "not_found", "error": "原终端会话已结束"});
                let frame = proto::frame(proto::S_ERROR, message.to_string().as_bytes());
                let _ = socket.send(axum::extract::ws::Message::Binary(frame.into())).await;
            }).into_response();
        }
        _ => {
            let startup = query.startup_command(&state.cfg.startup_command);
            // 同上：PTY 创建是阻塞操作，别占着 async worker
            let mgr = state.mgr.clone();
            let created = tokio::task::spawn_blocking(move || mgr.create(startup, cols, rows))
                .await
                .unwrap_or_else(|e| Err(format!("创建会话失败: {}", e)));
            match created {
                Ok(s) => s,
                Err(e) => {
                    // WebSocket 握手失败时浏览器拿不到 HTTP 状态码（只会看到
                    // "connection failed"），前端只能盲目重连 → 无限重试。
                    // 所以这里照样把连接建立起来，用 S_ERROR 帧把原因告诉前端，
                    // 前端收到后停止重试并把原因显示出来。
                    let (code, payload) = if e == session::MANAGER_STOPPED {
                        ("server_stopping", e)
                    } else if session::is_limit_error(&e) {
                        ("session_limit", e)
                    } else {
                        ("internal_error", e)
                    };
                    crate::log_warn!("WebSocket 会话创建失败 ({}): {}", code, payload);
                    let msg = serde_json::to_vec(&serde_json::json!({
                        "code": code,
                        "error": payload,
                    }))
                    .unwrap_or_else(|_| b"{\"code\":\"internal_error\"}".to_vec());
                    return ws
                        .on_upgrade(move |mut socket| async move {
                            let _ = socket
                                .send(axum::extract::ws::Message::Binary(Bytes::from(
                                    proto::frame(proto::S_ERROR, &msg),
                                )))
                                .await;
                            let _ = socket.send(axum::extract::ws::Message::Close(None)).await;
                        })
                        .into_response();
                }
            }
        }
    };

    let state2 = state.clone();
    ws.on_upgrade(move |socket| async move { terminal_loop(socket, state2, session, query.cols, query.rows).await })
}

/// 客户端挂载守卫：无论任务正常结束、被取消还是 panic，都会解绑，
/// 避免会话上的客户端计数只增不减（那样死会话就永远回收不掉）。
struct AttachGuard {
    session: Arc<Session>,
    cid: u64,
}

impl Drop for AttachGuard {
    fn drop(&mut self) {
        self.session.detach(self.cid);
        self.session.touch();
    }
}

/// 带超时的 WebSocket 发送：对端不读时不能无限期挂着。
/// 返回 false 表示应当断开这条连接。
async fn ws_send(socket: &mut WebSocket, msg: Message) -> bool {
    matches!(
        tokio::time::timeout(WS_SEND_TIMEOUT, socket.send(msg)).await,
        Ok(Ok(()))
    )
}

/// 终端数据通道主循环。
async fn terminal_loop(
    mut socket: WebSocket,
    state: Arc<AppState>,
    session: Arc<Session>,
    cols: Option<u16>,
    rows: Option<u16>,
) {
    // Respect the real PTY size for omitted dimensions; apply reconnect sizes
    // before replay/ready so a full-screen app does not repaint at the old size.
    let (cols, rows) = session.resize(cols, rows);
    let info = session.attach();
    let cid = info.cid;
    let mut rx = info.rx;
    let mut exited = info.exited;
    let _guard = AttachGuard {
        session: session.clone(),
        cid,
    };
    crate::log_info!(
        "客户端已连接：会话 {} (pid={}, altScreen={})",
        session.id,
        session.pid.unwrap_or(0),
        info.alt_screen
    );

    // 就绪帧：altScreen 说明这是全屏 TUI，客户端要先进入备用屏幕再回放
    let ready = serde_json::json!({
        "sid": session.id,
        "shell": session.shell,
        "cwd": session.cwd,
        "pid": session.pid,
        "cols": cols,
        "rows": rows,
        "version": state.cfg.version,
        "appName": state.cfg.app_name,
        "altScreen": info.alt_screen,
        "needAltEnter": info.need_alt_enter,
        "heartbeatMs": HEARTBEAT.as_millis() as u64,
    });
    let ready_bytes = serde_json::to_vec(&ready).unwrap_or_default();
    if !ws_send(
        &mut socket,
        Message::Binary(Bytes::from(proto::frame(proto::S_READY, &ready_bytes))),
    )
    .await
    {
        return;
    }

    // 断线重连回放。
    //
    // 按 64 KiB 分片，前端可以在网络仍传输回放时开始解析。
    // 前端容量足够容纳一次完整回放；真过载时重新请求快照，不从中间截断转义序列。
    for chunk in info.replay.chunks(REPLAY_CHUNK_SIZE) {
        if !ws_send(
            &mut socket,
            Message::Binary(Bytes::from(proto::frame(proto::S_OUTPUT, chunk))),
        )
        .await
        {
            return;
        }
    }

    // A replay snapshot is per connection (up to 4 MiB); do not keep its
    // allocation for the entire lifetime of the live WebSocket.
    drop(info.replay);

    // 全屏 TUI：给前台进程发一个 SIGWINCH，程序会自己把整个界面重画一遍
    // （不少 TUI 会响应它）。这里**不能**再补一条「进入备用屏幕并清屏」的序列，
    // 否则刚回放好的画面会被擦掉。
    if info.alt_screen && session.accepts_input() {
        session.notify_foreground(libc::SIGWINCH);
    }

    let mut heartbeat = tokio::time::interval(HEARTBEAT);
    heartbeat.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);

    loop {
        tokio::select! {
            // 服务端 → 客户端：先排完输出，再发送一次独立的退出状态。
            chunk = rx.recv() => {
                match chunk {
                    Some(frame) => {
                        if !ws_send(&mut socket, Message::Binary(frame.data)).await {
                            break;
                        }
                    }
                    None => {
                        // 慢客户端被摘除时也会关闭队列，但没有退出状态，应由前端重连回放。
                        if let Ok(info) = exited.try_recv() {
                            let payload = serde_json::to_vec(&info).unwrap_or_default();
                            if ws_send(
                                &mut socket,
                                Message::Binary(Bytes::from(proto::frame(proto::S_EXIT, &payload))),
                            ).await {
                                let _ = ws_send(&mut socket, Message::Close(None)).await;
                            }
                        }
                        break;
                    }
                }
            }
            // 客户端 → 服务端：输入 / 调整尺寸 / 信号
            msg = socket.recv() => {
                match msg {
                    Some(Ok(Message::Binary(raw))) => {
                        if !session.accepts_input() {
                            continue;
                        }
                        match handle_client_frame(&session, &raw).await {
                            FrameOutcome::Continue => {}
                            FrameOutcome::Error(msg) => {
                                crate::log_warn!("客户端输入处理失败: {}", msg);
                                let payload =
                                    serde_json::to_vec(&serde_json::json!({
                                        "code": "input_blocked",
                                        "error": msg,
                                    }))
                                    .unwrap_or_default();
                                let _ = ws_send(
                                    &mut socket,
                                    Message::Binary(Bytes::from(proto::frame(
                                        proto::S_ERROR,
                                        &payload,
                                    ))),
                                )
                                .await;
                                break;
                            }
                        }
                    }
                    Some(Ok(Message::Text(text))) => {
                        // 纯文本帧按终端输入处理
                        if !session.accepts_input() {
                            continue;
                        }
                        if let Err(e) = session.write_input(text.as_str().as_bytes().to_vec()).await {
                            if !session.accepts_input() {
                                continue;
                            }
                            crate::log_warn!("客户端输入处理失败: {}", e);
                            let payload =
                                serde_json::to_vec(&serde_json::json!({
                                    "code": "input_blocked",
                                    "error": e,
                                }))
                                .unwrap_or_default();
                            let _ = ws_send(
                                &mut socket,
                                Message::Binary(Bytes::from(proto::frame(
                                    proto::S_ERROR,
                                    &payload,
                                ))),
                            )
                            .await;
                            break;
                        }
                    }
                    Some(Ok(Message::Close(_))) | None => break,
                    Some(Ok(_)) => {}
                    Some(Err(_)) => break,
                }
            }
            // 穿过网关读超时，并让浏览器检测无 Close 事件的失联。
            // WebSocket 协议层 Ping 在浏览器 JS 中不可见。
            _ = heartbeat.tick() => {
                if !ws_send(&mut socket, Message::Binary(Bytes::from_static(&[proto::S_HEARTBEAT]))).await {
                    break;
                }
            }
        }
    }

    crate::log_info!("客户端已断开：会话 {}", session.id);
}

#[derive(Deserialize)]
struct PtyDimensions {
    cols: Option<u16>,
    rows: Option<u16>,
}

/// 客户端帧的处理结果。
enum FrameOutcome {
    /// 继续等待下一帧
    Continue,
    /// 出错：把原因用 S_ERROR 帧发给客户端后再关闭
    Error(String),
}

async fn handle_client_frame(session: &Arc<Session>, raw: &[u8]) -> FrameOutcome {
    let (kind, payload) = match proto::split(raw) {
        Some(v) => v,
        None => return FrameOutcome::Continue,
    };
    match kind {
        proto::C_INPUT => match session.write_input(payload.to_vec()).await {
            Ok(()) => FrameOutcome::Continue,
            // 写入超时：前台程序不读输入，PTY 缓冲区写满了。
            // 这时必须告诉用户原因，否则表现就是「终端突然卡死」。
            Err(e) => {
                if session.accepts_input() {
                    FrameOutcome::Error(e)
                } else {
                    // 退出与写输入并发时仍然排完输出，不从这里关闭 WebSocket。
                    FrameOutcome::Continue
                }
            }
        },
        proto::C_RESIZE => {
            if let Ok(v) = serde_json::from_slice::<PtyDimensions>(payload) {
                // A malformed frame does not resize the other axis to a default.
                session.resize(v.cols, v.rows);
            }
            FrameOutcome::Continue
        }
        proto::C_SIGNAL => {
            if let Ok(v) = serde_json::from_slice::<serde_json::Value>(payload) {
                if let Some(sig) = v.get("signal").and_then(|x| x.as_str()) {
                    send_signal(session, sig);
                }
            }
            FrameOutcome::Continue
        }
        proto::C_TERM_RESPONSE => {
            // 终端对 OSC/DA 查询的自动应答不是用户输入：必须经过
            // “发起查询的进程是否还在读”的校验，不能直接当键盘输入写 PTY。
            if let Err(e) = session.write_terminal_response(payload.to_vec()).await {
                crate::log_warn!("终端查询应答处理失败: {}", e);
            }
            FrameOutcome::Continue
        }
        _ => FrameOutcome::Continue,
    }
}

/// 向会话的前台进程组发送信号。
fn send_signal(session: &Arc<Session>, signal: &str) {
    let signo = match signal.to_ascii_uppercase().as_str() {
        "INT" => libc::SIGINT,
        "TERM" => libc::SIGTERM,
        "KILL" => libc::SIGKILL,
        "HUP" => libc::SIGHUP,
        "QUIT" => libc::SIGQUIT,
        "WINCH" => libc::SIGWINCH,
        _ => return,
    };
    session.notify_foreground(signo);
}

/// 静态资源 / 首页。
async fn static_handler(State(state): State<Arc<AppState>>, uri: Uri) -> Response {
    let path = uri.path();
    let prefix = state.cfg.gateway_prefix.clone();
    // 剥掉网关前缀，得到相对 ui 目录的路径
    let rel = if path == prefix {
        String::new()
    } else if let Some(rest) = path.strip_prefix(&format!("{}/", prefix)) {
        rest.to_string()
    } else {
        // 不带前缀的请求按相对路径处理（本地调试用）
        path.trim_start_matches('/').to_string()
    };
    if rel.is_empty() || rel == "index.html" {
        return serve_index(&state).await;
    }
    // URL 里的路径是百分号编码的：文件名里带编码字符的资源要解码后才找得到。
    // 解码后的路径依然交给 resolve_asset 做组件级校验（`..` 会被拒绝）。
    let rel = percent_decode(&rel);
    match resolve_asset(&state.cfg.ui_dir, &rel) {
        // 用 tokio::fs 而不是 std::fs：这个 handler 跑在 async 运行时里，
        // 1MB 的 JS / 500KB 的字体用同步读会把一个 worker 线程阻塞几毫秒，
        // 同时刻其它标签页的终端输出转发、心跳都会跟着卡。
        Some((full, _)) => match tokio::fs::read(&full).await {
            Ok(bytes) => {
                let mime = mime_for(&full);
                let immutable = rel.starts_with("assets/");
                let cache = if immutable {
                    "public, max-age=31536000, immutable"
                } else {
                    "public, max-age=60"
                };
                (
                    [
                        (header::CONTENT_TYPE, mime.to_string()),
                        (header::CACHE_CONTROL, cache.to_string()),
                    ],
                    bytes,
                )
                    .into_response()
            }
            Err(_) => not_found(),
        },
        None => not_found(),
    }
}

/// 读取首页模板并注入网关前缀等变量。
async fn serve_index(state: &Arc<AppState>) -> Response {
    let index_path = state.cfg.ui_dir.join("index.html");
    let template = match tokio::fs::read_to_string(&index_path).await {
        Ok(t) => t,
        Err(e) => {
            // 注意：不要把服务器上的绝对路径写进响应体（信息泄露），
            // 只在服务端日志里记录细节。
            crate::log_error!("读取前端 index.html 失败: {} ({})", index_path.display(), e);
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                "前端资源缺失，请检查应用安装是否完整".to_string(),
            )
                .into_response();
        }
    };
    let html = render_index(&template, &state.base_raw(), &state.cfg);
    (
        [
            (header::CONTENT_TYPE, "text/html; charset=utf-8".to_string()),
            (header::CACHE_CONTROL, "no-cache".to_string()),
        ],
        html,
    )
        .into_response()
}

/// 所有占位符都位于带引号的 HTML 属性中。只扫描原始模板一次，
/// 避免多次复制整个页面，也不会把配置值中形似占位符的文本再次展开。
fn render_index(mut template: &str, base: &str, cfg: &Config) -> String {
    let mut html = String::with_capacity(template.len());
    while let Some((before, tail)) = template.split_once("__FN_") {
        html.push_str(before);
        template = tail;
        let (value, rest) = match tail.split_once("__") {
            Some(("BASE_RAW" | "BASE", rest)) => (base, rest),
            Some(("VERSION", rest)) => (cfg.version.as_str(), rest),
            Some(("APPNAME", rest)) => (cfg.app_name.as_str(), rest),
            Some(("GATEWAY_PROOF", rest)) => (if cfg.dev_addr.is_none() { "required" } else { "off" }, rest),
            Some(("DISPLAY_NAME", rest)) => (cfg.display_name.as_str(), rest),
            _ => {
                html.push_str("__FN_");
                continue;
            }
        };
        for c in value.chars() {
            match c {
                '&' => html.push_str("&amp;"),
                '"' => html.push_str("&quot;"),
                '\'' => html.push_str("&#39;"),
                '<' => html.push_str("&lt;"),
                '>' => html.push_str("&gt;"),
                _ => html.push(c),
            }
        }
        template = rest;
    }
    html.push_str(template);
    html
}

/// 百分号解码（只处理 %XX，不把 `+` 当空格）。
///
/// URL 路径里的文件名可能是编码过的（中文、空格等），
/// 不解码就会 404。解码后的结果仍然要过 `resolve_asset` 的路径穿越校验。
fn percent_decode(s: &str) -> String {
    let bytes = s.as_bytes();
    let mut out: Vec<u8> = Vec::with_capacity(bytes.len());
    let mut i = 0usize;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let Ok(hex) = std::str::from_utf8(&bytes[i + 1..i + 3]) {
                if let Ok(b) = u8::from_str_radix(hex, 16) {
                    out.push(b);
                    i += 3;
                    continue;
                }
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// 把 URL 路径安全映射到 ui_dir 下的文件，阻断路径穿越。
fn resolve_asset(ui_dir: &Path, rel: &str) -> Option<(PathBuf, bool)> {
    let mut out = ui_dir.to_path_buf();
    let mut depth = 0usize;
    for comp in Path::new(rel).components() {
        match comp {
            Component::Normal(part) => {
                depth += 1;
                if depth > 8 {
                    return None;
                }
                out.push(part);
            }
            Component::CurDir => {}
            _ => return None,
        }
    }
    if out.is_file() {
        Some((out, true))
    } else {
        None
    }
}

fn not_found() -> Response {
    (
        StatusCode::NOT_FOUND,
        axum::Json(serde_json::json!({"ok": false, "error": "not found"})),
    )
        .into_response()
}

fn mime_for(path: &Path) -> &'static str {
    match path
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_ascii_lowercase()
        .as_str()
    {
        "html" | "htm" => "text/html; charset=utf-8",
        "js" | "mjs" => "text/javascript; charset=utf-8",
        "css" => "text/css; charset=utf-8",
        "json" | "map" => "application/json; charset=utf-8",
        "svg" => "image/svg+xml",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "ico" => "image/x-icon",
        "webp" => "image/webp",
        "woff" => "font/woff",
        "woff2" => "font/woff2",
        "ttf" => "font/ttf",
        "wasm" => "application/wasm",
        "txt" => "text/plain; charset=utf-8",
        _ => "application/octet-stream",
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn gateway_requires_sop_proof_without_fetch_metadata() {
        use axum::http::HeaderMap;
        let mut h = HeaderMap::new();
        h.insert(header::HOST, HeaderValue::from_static("nas.local"));
        h.insert(header::ORIGIN, HeaderValue::from_static("https://nas.local"));
        assert!(!browser_origin_allowed(&h, true, false, "secret")); // actual dev listener is HTTP
        assert!(!browser_origin_allowed(&h, false, false, "secret"));
        h.insert("x-nas-webterm-client", HeaderValue::from_static("1"));
        assert!(browser_origin_allowed(&h, false, false, "secret"));
        assert!(!browser_origin_allowed(&h, false, true, "secret"));
        h.insert("sec-websocket-protocol", HeaderValue::from_static("nas-webterm.v1,nwt.secret"));
        assert!(browser_origin_allowed(&h, false, true, "secret"));
        assert!(!browser_origin_allowed(&h, false, true, "wrong"));
        h.insert("sec-fetch-site", HeaderValue::from_static("cross-site"));
        assert!(!browser_origin_allowed(&h, false, true, "secret"));
    }

    #[test]
    fn browser_origins_are_fail_closed_for_cross_origin_and_duplicate_headers() {
        use axum::http::HeaderMap;
        let mut headers = HeaderMap::new();
        headers.insert(header::HOST, HeaderValue::from_static("nas.local:5666"));
        assert!(browser_origin_allowed(&headers, true, false, "proof")); // authenticated native socket clients
        headers.insert(header::ORIGIN, HeaderValue::from_static("http://nas.local:5666"));
        assert!(browser_origin_allowed(&headers, true, false, "proof"));
        headers.insert(header::ORIGIN, HeaderValue::from_static("https://other.local"));
        assert!(!browser_origin_allowed(&headers, true, false, "proof"));
        headers.insert("sec-fetch-site", HeaderValue::from_static("same-site"));
        assert!(!browser_origin_allowed(&headers, true, false, "proof"));
        headers.insert("sec-fetch-site", HeaderValue::from_static("cross-site"));
        assert!(!browser_origin_allowed(&headers, true, false, "proof"));
        headers.insert("sec-fetch-site", HeaderValue::from_static("same-origin"));
        assert!(browser_origin_allowed(&headers, true, false, "proof")); // proxy may rewrite Host internally
        headers.insert(header::ORIGIN, HeaderValue::from_static("null"));
        assert!(!browser_origin_allowed(&headers, true, false, "proof"));
        headers.insert(header::ORIGIN, HeaderValue::from_static("https://nas.local"));
        headers.append(header::ORIGIN, HeaderValue::from_static("https://other.local"));
        assert!(!browser_origin_allowed(&headers, true, false, "proof"));
    }

    #[test]
    fn blank_shell_overrides_both_startup_sources() {
        let mut query = WsQuery { sid: None, rows: None, cols: None, cmd: None, shell_only: false };
        assert_eq!(query.startup_command(" configured ").as_deref(), Some(" configured "));
        assert_eq!(query.startup_command("  "), None);
        query.cmd = Some("requested".into());
        assert_eq!(query.startup_command("configured").as_deref(), Some("requested"));
        query.shell_only = true;
        assert_eq!(query.startup_command("configured"), None);
        query.cmd = None;
        assert_eq!(query.startup_command("configured"), None);
    }

    #[test]
    fn index_escapes_attributes_and_does_not_expand_configuration() {
        let cfg = Config {
            display_name: "终端 \"A\" & 'B' <demo>".into(),
            app_name: "__FN_DISPLAY_NAME__".into(),
            version: "1.2.3".into(),
            ..Config::default()
        };
        let template = r#"<html data-fn-base="__FN_BASE_RAW__" data-fn-app-name="__FN_APPNAME__" data-fn-display-name="__FN_DISPLAY_NAME__" data-fn-version="__FN_VERSION__"><script src="__FN_BASE_RAW__assets/app.js"></script>"#;
        assert_eq!(
            render_index(template, "/app/a&b/", &cfg),
            r#"<html data-fn-base="/app/a&amp;b/" data-fn-app-name="__FN_DISPLAY_NAME__" data-fn-display-name="终端 &quot;A&quot; &amp; &#39;B&#39; &lt;demo&gt;" data-fn-version="1.2.3"><script src="/app/a&amp;b/assets/app.js"></script>"#
        );
        assert_eq!(
            render_index("__FN_OTHER____FN_BASE____FN_", "/", &cfg),
            "__FN_OTHER__/__FN_"
        );
    }

    #[test]
    fn percent_decode_decodes_hex_escapes() {
        assert_eq!(percent_decode("a%20b"), "a b");
        assert_eq!(percent_decode("%E4%B8%AD"), "中");
        assert_eq!(percent_decode("plain"), "plain");
    }

    #[test]
    fn percent_decode_leaves_plus_and_broken_escapes() {
        // '+' 在路径里是字面加号，不能当空格
        assert_eq!(percent_decode("a+b"), "a+b");
        // 不完整 / 非法的转义保持原样
        assert_eq!(percent_decode("100%"), "100%");
        assert_eq!(percent_decode("%zz"), "%zz");
        assert_eq!(percent_decode("%4"), "%4");
    }
}
