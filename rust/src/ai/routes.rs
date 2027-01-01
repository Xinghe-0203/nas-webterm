//! AI 助手的 HTTP 接口。
//!
//! 整个模块只在 `feature = "ai"` 下编译：普通版（`--no-default-features`）
//! 的二进制里**不会包含这些代码**，也不注册对应路由。

use std::sync::Arc;

use axum::extract::State;
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use axum::Router;

use super::agent::{ClaimError, RunClaim};
use crate::web::AppState;

// ------------------------------------------------------------------ AI 助手

/// 读长期记忆（跨会话保留的事实）。
pub async fn ai_get_memory(State(state): State<Arc<AppState>>) -> Response {
    match state.ai.memory.read() {
        Ok(text) => axum::Json(serde_json::json!({"ok": true, "data": {"text": text}})).into_response(),
        Err(_) => (StatusCode::INTERNAL_SERVER_ERROR,
            axum::Json(serde_json::json!({"ok": false, "error": "无法读取长期记忆"}))).into_response(),
    }
}

/// 覆写长期记忆（设置窗里手动编辑；传空文本 = 清空）。
pub async fn ai_set_memory(
    State(state): State<Arc<AppState>>,
    body: Option<axum::Json<serde_json::Value>>,
) -> Response {
    if state.ai.store_profile { return store_refusal("商店版不启用长期记忆"); }
    let Some(axum::Json(payload)) = body else {
        return (StatusCode::BAD_REQUEST, axum::Json(serde_json::json!({"ok":false,"error":"缺少请求体"}))).into_response();
    };
    // Only an explicit empty string is a clear request, not a missing/mistyped field.
    let Some(text) = payload.get("text").and_then(|v| v.as_str()) else {
        return (StatusCode::BAD_REQUEST,
            axum::Json(serde_json::json!({"ok": false, "error": "text 必须是字符串"}))).into_response();
    };
    match state.ai.memory.replace(text, state.ai.get().memory_max_chars()) {
        Ok(()) => axum::Json(serde_json::json!({"ok": true, "data": {"text": text}})).into_response(),
        Err(e) => (
            StatusCode::BAD_REQUEST,
            axum::Json(serde_json::json!({"ok": false, "error": e})),
        )
            .into_response(),
    }
}


pub async fn ai_get_config(State(state): State<Arc<AppState>>) -> Response {
    axum::Json(serde_json::json!({
        "ok": true,
        "data": state.ai.get().public_view(),
    }))
    .into_response()
}

pub async fn ai_set_config(
    State(state): State<Arc<AppState>>,
    body: Option<axum::Json<serde_json::Value>>,
) -> Response {
    let patch = match body {
        Some(axum::Json(v)) => v,
        None => {
            return (
                StatusCode::BAD_REQUEST,
                axum::Json(serde_json::json!({"ok": false, "error": "缺少请求体"})),
            )
                .into_response()
        }
    };
    let gate = state.ai.dispatch_gate.clone().write_owned().await;
    let ai = state.ai.clone();
    // The worker owns the gate even if the HTTP client disconnects mid-save.
    match tokio::task::spawn_blocking(move || {
        let _guard = gate;
        ai.update(&patch)
    })
    .await
    .unwrap_or_else(|_| Err("AI 设置保存任务中断".into()))
    {
        Ok(cfg) => {
            axum::Json(serde_json::json!({"ok": true, "data": cfg.public_view()})).into_response()
        }
        Err(e) => (
            StatusCode::BAD_REQUEST,
            axum::Json(serde_json::json!({"ok": false, "error": e})),
        )
            .into_response(),
    }
}

/// 测试连接：用当前（或表单里尚未保存的）配置发一次最小请求。
///
/// 配置错误（地址写错、Key 无效、模型名不对）在真实对话里的表现是
/// 「AI 一直不回」，用户很难判断是哪一项错了。这里在设置窗里直接跑一次
/// `ping`，几秒内返回成功/失败与上游错误原文，不用先保存再试。
#[derive(serde::Deserialize)]
struct AiTestBody {
    #[serde(default, rename = "externalProcessingConsent")]
    consent: bool,
    #[serde(default)]
    protocol: Option<super::provider::ProviderProtocol>,
    #[serde(default, alias = "baseUrl")]
    base_url: Option<String>,
    #[serde(default, alias = "apiKey")]
    api_key: Option<String>,
    #[serde(default)]
    model: Option<String>,
}

async fn ai_test_config(
    State(state): State<Arc<AppState>>,
    body: Option<axum::Json<AiTestBody>>,
) -> Response {
    let mut cfg = state.ai.get();
    if state.ai.store_profile && !body.as_ref().is_some_and(|b| {
        b.0.consent && b.0.protocol.is_some() && b.0.base_url.as_deref().is_some_and(|v| !v.trim().is_empty())
            && b.0.model.as_deref().is_some_and(|v| !v.trim().is_empty())
    }) { return store_refusal("测试前请明确选择供应商、模型和地址，并同意发送连通性请求"); }
    if let Some(axum::Json(patch)) = body {
        if let Err(error) = cfg.apply_provider(patch.protocol, patch.base_url.as_deref(), patch.api_key.as_deref()) {
            return (
                StatusCode::BAD_REQUEST,
                axum::Json(serde_json::json!({"ok": false, "error": error})),
            )
                .into_response();
        }
        if let Some(m) = patch.model.as_deref().map(str::trim).filter(|m| !m.is_empty()) {
            cfg.model = m.to_string();
        }
    }
    if cfg.api_key.trim().is_empty() {
        return (
            StatusCode::BAD_REQUEST,
            axum::Json(serde_json::json!({"ok": false, "error": "尚未配置 API Key"})),
        )
            .into_response();
    }
    if state.ai.store_profile && !cfg.base_url.starts_with("https://") { return store_refusal("商店版仅支持 HTTPS 模型服务"); }
    // 保持 OpenAI 的最小探测预算。Anthropic 不猜测不同模型的
    // 思考参数，适当增加预算且区分「接口响应」与「确认完整正文」。
    cfg.stream = true;
    cfg.max_tokens = if cfg.is_anthropic() { 256 } else { 8 };
    cfg.temperature = 0.0;
    cfg.use_probe_reasoning();
    let messages = vec![
        serde_json::json!({"role": "system", "content": "你是连通性测试助手，只回复 OK。"}),
        serde_json::json!({"role": "user", "content": "ping"}),
    ];
    let request = crate::ai::request_body(&cfg, &messages);
    let started = std::time::Instant::now();
    // 配置错误应当在几秒内就暴露，而不是让用户等满 120 秒
    let mut rx = match crate::ai::call_model_probe(&cfg, &request, 20) {
        Ok(rx) => rx,
        Err(e) => {
            return (
                StatusCode::BAD_REQUEST,
                axum::Json(serde_json::json!({"ok": false, "error": e})),
            )
                .into_response()
        }
    };
    let mut text = String::new();
    let mut done = false;
    let mut probe_limited = false;
    let mut upstream_error = None;
    let mut finished: Option<(bool, String)> = None;
    while let Some(event) = rx.recv().await {
        match event {
            crate::ai::StreamEvent::Line(line) => {
                if let Some(d) = line.into_delta() {
                    if let Some(err) = d.error {
                        upstream_error = Some(err);
                        break;
                    }
                    if d.tool.is_some() || d.tool_finished {
                        upstream_error = Some("连接测试未声明工具，但模型返回了工具调用".to_string());
                        break;
                    }
                    done |= d.done;
                    probe_limited |= d.probe_limited;
                    if text.len() < 512 {
                        text.extend(d.text.chars().take(80));
                    }
                }
            }
            crate::ai::StreamEvent::Finished { success, stderr } => {
                finished = Some((success, stderr));
                break;
            }
        }
    }
    let latency_ms = started.elapsed().as_millis();
    let (success, stderr) = finished.unwrap_or((false, "请求未返回结果".to_string()));
    let empty_reply = text.trim().is_empty();
    if success && (!done || (!cfg.is_anthropic() && empty_reply)) {
        upstream_error.get_or_insert_with(|| "模型未返回完整正文，请检查接口和模型名".to_string());
    }
    if let Some(err) = upstream_error {
        return (
            StatusCode::BAD_GATEWAY,
            axum::Json(serde_json::json!({
                "ok": false,
                "error": crate::ai::friendly_model_error(&err, &cfg.api_key),
                "latencyMs": latency_ms,
            })),
        )
            .into_response();
    }
    if !success {
        return (
            StatusCode::BAD_GATEWAY,
            axum::Json(serde_json::json!({
                "ok": false,
                "error": format!("连接失败：{}", crate::ai::friendly_model_error(&stderr, &cfg.api_key)),
                "latencyMs": latency_ms,
            })),
        )
            .into_response();
    }
    let limited = cfg.is_anthropic() && (probe_limited || empty_reply);
    let warning = if probe_limited {
        "探测达到回复长度限制；尚未验证完整正文或工具调用。"
    } else if limited {
        "未返回可见正文；尚未验证完整正文或工具调用。"
    } else {
        ""
    };
    // Upstreams may echo authentication data into their answer too.
    let reply: String = text.replace(cfg.api_key.trim(), "[已隐藏]").trim().chars().take(80).collect();
    axum::Json(serde_json::json!({
        "ok": true,
        "data": {
            "model": cfg.model,
            "baseUrl": cfg.base_url,
            "latencyMs": latency_ms,
            "reply": reply,
            "limited": limited,
            "warning": warning,
        },
    }))
    .into_response()
}

// ---------------------------------------------------------------- agent 接口

fn store_refusal(error: &str) -> Response {
    (StatusCode::FORBIDDEN, axum::Json(serde_json::json!({"ok":false,"error":error}))).into_response()
}
#[derive(serde::Deserialize)]
#[serde(rename_all="camelCase")]
struct ConsentScope { protocol: super::provider::ProviderProtocol, base_url: String, model: String, include_context: bool }
impl ConsentScope {
    fn matches(&self, cfg: &super::AiConfig) -> bool {
        self.protocol == cfg.protocol && self.base_url.trim().trim_end_matches('/') == cfg.base_url.trim_end_matches('/')
            && self.model == cfg.model && self.include_context == cfg.include_context
    }
}
#[derive(serde::Deserialize)]
struct AgentStartBody {
    #[serde(default, rename="consentScope")]
    consent_scope: Option<ConsentScope>,
    #[serde(default, rename="externalProcessingConsent")]
    consent: bool,
    sid: String,
    text: String,
    #[serde(default)]
    messages: Vec<crate::ai::ChatMessage>,
    /// 续哪个会话（空 = 新会话）。服务端据此把这一轮追加到对应的历史里。
    #[serde(default, alias = "conversationId")]
    conversation_id: Option<String>,
    /// 断线重连：要接回的任务 id（前端从响应头 X-Run-Id 拿到的）
    #[serde(default, alias = "resumeRunId")]
    resume_run_id: Option<String>,
    /// 客户端生成的请求 id：同一条消息的所有重试共用同一个值。
    ///
    /// 比「比对文本」更准确：用户短时间内又问了一遍同样的话时，
    /// 不应该被当成重试、直接回放旧答案。
    #[serde(default, alias = "requestId")]
    request_id: Option<String>,
    /// 已经收到的最后一条事件序号：服务端从它之后接着发
    #[serde(default, alias = "afterSeq")]
    after_seq: u64,
}

/// 断线重连：接回正在跑的任务。
#[derive(serde::Deserialize)]
struct AgentResumeBody {
    #[serde(default, alias = "runId")]
    run_id: String,
    #[serde(default)]
    sid: Option<String>,
    #[serde(default, alias = "requestId")]
    request_id: Option<String>,
    /// 已经收到的最后一条事件序号（从 SSE 的 id 字段拿）
    #[serde(default, alias = "afterSeq")]
    after_seq: u64,
}

/// 接回一个还在跑的任务，把断线期间漏掉的事件补上。
///
/// 手机上切后台、锁屏、地铁里网络抖动都会让 SSE 断掉。原来的行为是
/// 任务直接死掉——模型调用花了钱、命令执行了一半，用户回来只看到半截。
/// 现在任务会进入宽限期等客户端回来，这里就是它回来的入口。
async fn ai_agent_resume(
    State(state): State<Arc<AppState>>,
    body: Option<axum::Json<AgentResumeBody>>,
) -> Response {
    let Some(axum::Json(payload)) = body else {
        return (
            StatusCode::BAD_REQUEST,
            axum::Json(serde_json::json!({"ok": false, "error": "缺少请求体"})),
        )
            .into_response();
    };
    let run = if payload.run_id.is_empty() {
        payload.sid.as_deref().zip(payload.request_id.as_deref())
            .and_then(|(sid, id)| state.agents.find_request(sid, id))
    } else {
        state.agents.get(&payload.run_id)
            .filter(|run| payload.sid.as_deref().is_none_or(|sid| sid == run.sid))
            .filter(|run| payload.request_id.as_deref().is_none_or(|id| id == run.request_id))
    };
    let Some(run) = run else {
        // 任务已经结束或不存在：前端应当按「任务已结束」处理
        return (
            StatusCode::NOT_FOUND,
            axum::Json(serde_json::json!({
                "ok": false,
                "error": "任务已结束或不存在",
                "code": "not_found",
            })),
        )
            .into_response();
    };
    if !run.is_retryable() {
        return (
            StatusCode::NOT_FOUND,
            axum::Json(serde_json::json!({
                "ok": false,
                "error": "任务已结束",
                "code": "not_found",
            })),
        )
            .into_response();
    }
    let ids = Some((run.id.clone(), run.conversation_id.clone()));
    sse_response(&run.bus(), payload.after_seq, ids)
}

/// 会话列表（最近的在前）。
async fn ai_history_list(State(state): State<Arc<AppState>>) -> Response {
    let items = state.ai.history().list();
    axum::Json(serde_json::json!({
        "ok": true,
        "data": {"items": items},
    }))
    .into_response()
}

/// 某个会话的完整内容（用于打开历史会话并继续聊）。
async fn ai_history_get(
    State(state): State<Arc<AppState>>,
    axum::extract::Path(id): axum::extract::Path<String>,
) -> Response {
    match state.ai.history().detail_json(&id) {
        // Already escaped/enveloped when the record was saved. Sending immutable Bytes
        // avoids cloning, building a serde_json::Value, and serializing up to 4 MiB on a worker.
        Some(body) => ([(axum::http::header::CONTENT_TYPE, "application/json")], body).into_response(),
        None => (
            StatusCode::NOT_FOUND,
            axum::Json(serde_json::json!({
                "ok": false,
                "error": "会话不存在或已被删除",
                "code": "not_found",
            })),
        )
            .into_response(),
    }
}

/// 删除一个会话。
async fn ai_history_delete(
    State(state): State<Arc<AppState>>,
    axum::extract::Path(id): axum::extract::Path<String>,
) -> Response {
    let store = state.ai.history().clone();
    let lookup = id.clone();
    match tokio::task::spawn_blocking(move || store.delete(&lookup)).await {
        Ok(Ok(true)) => axum::Json(serde_json::json!({"ok": true, "data": {"id": id}})).into_response(),
        Ok(Ok(false)) => (StatusCode::NOT_FOUND, axum::Json(serde_json::json!({
            "ok": false, "error": "会话不存在", "code": "not_found",
        }))).into_response(),
        Ok(Err(e)) => history_write_error(e),
        Err(e) => history_write_error(e),
    }
}

/// 清空全部聊天记录。
async fn ai_history_clear(State(state): State<Arc<AppState>>) -> Response {
    let store = state.ai.history().clone();
    match tokio::task::spawn_blocking(move || store.clear()).await {
        Ok(Ok(())) => axum::Json(serde_json::json!({"ok": true})).into_response(),
        Ok(Err(e)) => history_write_error(e),
        Err(e) => history_write_error(e),
    }
}

fn history_write_error(error: impl std::fmt::Display) -> Response {
    crate::log_warn!("聊天记录删除失败: {}", error);
    (StatusCode::INTERNAL_SERVER_ERROR, axum::Json(serde_json::json!({
        "ok": false, "code": "history_write_failed", "error": "聊天记录未能保存修改，请检查磁盘空间与写入权限后重试。",
    }))).into_response()
}

/// 启动一次 agent 任务，事件以 SSE 推给前端。
///
/// 事件类型：
/// - `{"type":"start","runId":...}`
/// - `{"type":"thinking_start","step":N}`  模型开始一轮思考
/// - `{"type":"thinking","step":N,"text":"..."}` 思考过程增量（有 reasoning_content 时）
/// - `{"type":"thinking_end","step":N,"seconds":N}` 思考结束
/// - `{"type":"md","text":"..."}`          流式 Markdown 片段
/// - `{"type":"command","command":...,
///    "purpose":...,"danger":...,"reason":...,"auto":bool}` 命令卡片
/// - `{"type":"exec","command":"..."}`     已写入 PTY
/// - `{"type":"observed","output":"...","timedOut":bool}` 命令输出已回收
/// - `{"type":"done"}` / `{"type":"error","error":"..."}`
async fn ai_agent_start(
    State(state): State<Arc<AppState>>,
    body: Option<axum::Json<AgentStartBody>>,
) -> Response {
    let Some(axum::Json(payload)) = body else {
        return (
            StatusCode::BAD_REQUEST,
            axum::Json(serde_json::json!({"ok": false, "error": "缺少请求体"})),
        )
            .into_response();
    };
    if let Some(id) = payload.resume_run_id.as_deref().filter(|id| !id.is_empty()) {
        if let Some(run) = state.agents.get(id).filter(|r| {
            r.sid == payload.sid && r.is_retryable()
                && payload.request_id.as_deref().is_none_or(|rid| rid == r.request_id)
        }) {
            return sse_response(&run.bus(), payload.after_seq, Some((run.id.clone(), run.conversation_id.clone())));
        }
        return (StatusCode::GONE, axum::Json(serde_json::json!({
            "ok": false, "error": "原任务已过期或不存在", "code": "expired"
        }))).into_response();
    }
    let (cfg, policy) = state.ai.for_run();
    if state.ai.store_profile && (!payload.consent || !payload.consent_scope.as_ref().is_some_and(|s| s.matches(&cfg))) {
        return store_refusal("模型服务、上下文或同意状态已变化；请重新核对后发送");
    }
    if !cfg.enabled {
        return (
            StatusCode::BAD_REQUEST,
            axum::Json(serde_json::json!({"ok": false, "error": "AI 助手未启用，请先在设置里开启"})),
        )
            .into_response();
    }
    if cfg.api_key.trim().is_empty() {
        return (
            StatusCode::BAD_REQUEST,
            axum::Json(serde_json::json!({"ok": false, "error": "尚未配置 API Key"})),
        )
            .into_response();
    }
    let Some(session) = state.mgr.get(&payload.sid) else {
        return (
            StatusCode::NOT_FOUND,
            axum::Json(serde_json::json!({"ok": false, "error": "会话不存在", "code": "not_found"})),
        )
            .into_response();
    };

    let history_store = state.ai.history().clone();
    let generation = history_store.generation();
    let existing = payload.conversation_id.as_deref().filter(|id| history_store.contains(id));
    let run = match state.agents.claim(
        &payload.sid, payload.request_id.as_deref().unwrap_or(""),
        &payload.text, existing, payload.after_seq,
    ) {
        Ok(RunClaim::Start(run)) => run,
        Ok(RunClaim::Replay(run)) => {
            return sse_response(&run.bus(), payload.after_seq,
                Some((run.id.clone(), run.conversation_id.clone())));
        }
        Err(error) => {
            let (status, code, message) = match error {
                ClaimError::Busy => (StatusCode::CONFLICT, "busy", "该会话已有 AI 任务正在运行，请等它结束或先停止"),
                ClaimError::Expired => (StatusCode::GONE, "expired", "原任务已过期或停止，不会重新执行"),
                ClaimError::Invalid => (StatusCode::BAD_REQUEST, "invalid", "请求内容为空或与原请求标识不匹配"),
                ClaimError::Unavailable => (StatusCode::SERVICE_UNAVAILABLE, "unavailable", "无法安全分配任务标识"),
            };
            return (status, axum::Json(serde_json::json!({
                "ok": false, "error": message, "code": code
            }))).into_response();
        }
    };
    // 仅新任务需要收集模型上下文。重试不能重复触发模型或重新读取整个终端。
    let terminal_ctx = if cfg.include_context {
        Some(crate::ai::terminal_context(&session, cfg.context_chars())).filter(|t| !t.trim().is_empty())
    } else {
        None
    };
    let history = match existing {
        Some(id) => history_store.model_context(id, cfg.history_turns()),
        None => payload.messages,
    };
    let continued = existing.is_some();
    // 长期记忆：跨会话保留的事实（模型用 <remember> 写入）
    let (memory_ticket, memory) = if cfg.memory_enabled {
        state.ai.agent_memory()
    } else { (None, None) };
    // 先建 SSE 响应（= 订阅事件总线），再启动任务：
    // 反过来的话任务可能已经跑完了，订阅才建立，中间的事件就漏了。
    let resp = sse_response(
        &run.bus(),
        0,
        Some((run.id.clone(), run.conversation_id.clone())),
    );
    tokio::spawn(crate::ai::agent::run_task(
        run,
        state.ai.clone(),
        super::agent::TaskInput {
            cfg,
            policy,
            session,
            user_text: payload.text,
            history,
            terminal_context: terminal_ctx,
            memory,
            memory_ticket,
            generation,
            continued,
        },
    ));

    resp
}

/// 构造 SSE 响应。
///
/// `after_seq` 是客户端已经收到的最后一条事件序号：服务端把序号更大的
/// 事件先补发一遍，再接上实时流。客户端断线重连时带着这个序号来，
/// 就不会漏看中间的内容，也不会重复。
fn sse_response(
    bus: &std::sync::Arc<crate::ai::events::EventBus>,
    after_seq: u64,
    ids: Option<(String, String)>,
) -> axum::response::Response {
    // 先订阅再补发：订阅在前，保证补发期间产生的新事件不会丢。
    //
    // 但这样一来，「订阅之后、快照之前」那段时间产生的事件会**同时**
    // 出现在补发列表和实时流里 → 客户端收到两遍。解决办法是记住快照的
    // 最大序号，实时流里比它小的直接跳过。
    let (sub_id, rx) = bus.subscribe();
    let Some(snapshot) = bus.replay_since(after_seq) else {
        bus.unsubscribe(sub_id);
        return (StatusCode::GONE, axum::Json(serde_json::json!({
            "ok": false, "code": "expired", "error": "任务事件已超出回放窗口，请查看聊天记录；不会重新执行"
        }))).into_response();
    };
    let snapshot_max = snapshot.last().map(|(s, _)| *s).unwrap_or(after_seq);
    let replay = snapshot.into_iter().map(|(_, f)| f);
    // 心跳：模型思考时可能几十秒不吐一个字，中间的反代 / 网关会当成
    // 空闲连接把 SSE 掐掉（手机锁屏后尤其明显）。定期发一行 SSE 注释
    // （客户端会忽略）就能把连接保活。
    let mut heartbeat = tokio::time::interval(std::time::Duration::from_secs(15));
    heartbeat.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    // 客户端断开时取消订阅：agent 由此知道「没人看了」。
    // guard 必须活到响应体被丢弃为止，所以它跟着 stream 一起走
    // （放进 stream 的状态里，流结束/被丢弃时才 Drop）。
    let stream = futures_util::stream::unfold(
        (
            rx,
            replay.into_iter(),
            Some(SubscriptionGuard { bus: bus.clone(), id: sub_id }),
            snapshot_max,
            heartbeat,
        ),
        |(mut rx, mut replay, guard, snapshot_max, mut heartbeat)| async move {
            loop {
                if let Some(chunk) = replay.next() {
                    return Some((Ok::<_, std::convert::Infallible>(chunk), (rx, replay, guard, snapshot_max, heartbeat)));
                }
                tokio::select! {
                    maybe = rx.recv() => match maybe {
                        Some((seq, chunk)) => {
                            // 补发快照里已经给过的，不重复给
                            if seq <= snapshot_max {
                                continue;
                            }
                            return Some((Ok(chunk), (rx, replay, guard, snapshot_max, heartbeat)));
                        }
                        None => return None,
                    },
                    _ = heartbeat.tick() => {
                        // SSE 注释行：客户端不渲染，只用来保活
                        return Some((Ok(": ping\n\n".to_string()), (rx, replay, guard, snapshot_max, heartbeat)));
                    }
                }
            }
        },
    );

    let mut resp = axum::response::Response::new(axum::body::Body::from_stream(stream));
    resp.headers_mut().insert(
        axum::http::header::CONTENT_TYPE,
        axum::http::HeaderValue::from_static("text/event-stream; charset=utf-8"),
    );
    resp.headers_mut().insert(
        axum::http::header::CACHE_CONTROL,
        axum::http::HeaderValue::from_static("no-cache"),
    );
    if let Some((run_id, conversation_id)) = ids {
        resp.headers_mut().insert(
            "X-Run-Id",
            axum::http::HeaderValue::from_str(&run_id)
                .unwrap_or_else(|_| axum::http::HeaderValue::from_static("run")),
        );
        // 前端据此记住「现在是哪个会话」，下一轮继续追加到它后面。
        if !conversation_id.is_empty() {
            resp.headers_mut().insert(
                "X-Conversation-Id",
                axum::http::HeaderValue::from_str(&conversation_id)
                    .unwrap_or_else(|_| axum::http::HeaderValue::from_static("conv")),
            );
        }
    }
    resp
}

/// SSE 连接结束时取消订阅。
///
/// 客户端断开（关页面 / 网络断了）时，订阅被撤销，agent 就知道
/// 「现在没人看」，进入宽限期等它回来。
struct SubscriptionGuard {
    bus: std::sync::Arc<crate::ai::events::EventBus>,
    id: u64,
}

impl Drop for SubscriptionGuard {
    fn drop(&mut self) {
        self.bus.unsubscribe(self.id);
    }
}

#[derive(serde::Deserialize)]
struct DecideBody {
    #[serde(default, rename = "runId")]
    run_id: String,
    #[serde(default)]
    sid: String,
    #[serde(default, rename = "requestId")]
    request_id: String,
    /// run / skip / stop
    decision: String,
    step: Option<usize>,
    #[serde(default)]
    command: Option<String>,
    #[serde(default, rename = "confirmToken")]
    confirm_token: Option<String>,
}

/// 用户对「待审批命令」的决定。
async fn ai_agent_decide(
    State(state): State<Arc<AppState>>,
    body: Option<axum::Json<DecideBody>>,
) -> Response {
    let Some(axum::Json(payload)) = body else {
        return (
            StatusCode::BAD_REQUEST,
            axum::Json(serde_json::json!({"ok": false, "error": "缺少请求体"})),
        )
            .into_response();
    };
    if state.ai.store_profile && (payload.decision == "arm" || payload.decision == "run") {
        return store_refusal("商店版只提供建议，不执行命令");
    }
    // 没收到首个响应头时，仅允许按 sid + requestId 停止，不允许据此批准命令。
    if payload.run_id.is_empty() && payload.decision == "stop" && payload.step.is_none()
        && state.agents.stop_request(&payload.sid, &payload.request_id) {
        return axum::Json(serde_json::json!({
            "ok": true, "data": {"cancelled": true},
        })).into_response();
    }
    let Some(run) = state.agents.get(&payload.run_id)
        .filter(|r| payload.sid.is_empty() || r.sid == payload.sid)
        .filter(|r| payload.request_id.is_empty() || r.request_id == payload.request_id)
    else {
        return (
            StatusCode::NOT_FOUND,
            axum::Json(serde_json::json!({
                "ok": false, "error": "任务不存在或已结束", "code": "not_found",
            })),
        )
            .into_response();
    };
    if matches!(payload.decision.as_str(), "arm" | "run") {
        let cfg = state.ai.get();
        if !cfg.enabled || cfg.read_only {
            return (StatusCode::CONFLICT, axum::Json(serde_json::json!({"ok":false,"error":"AI 目前不允许执行命令","code":"read_only"}))).into_response();
        }
    }
    if payload.decision == "arm" {
        return match run.arm(payload.step, payload.command.as_deref()) {
            Ok(token) => {
                if state
                    .ai
                    .audit
                    .record(&run.id, payload.step, super::audit::Action::Armed, None)
                    .await
                    .is_err()
                {
                    return (
                        StatusCode::SERVICE_UNAVAILABLE,
                        axum::Json(serde_json::json!({"ok":false,"error":"审计写入失败"})),
                    )
                        .into_response();
                }
                axum::Json(serde_json::json!({"ok":true,"data":{"confirmToken":token,"expiresInSeconds":30}})).into_response()
            }
            Err(code) => decision_error(code),
        };
    }
    let decision = match payload.decision.as_str() {
        "run" => crate::ai::agent::Decision::Run,
        "skip" => crate::ai::agent::Decision::Skip,
        "stop" => crate::ai::agent::Decision::Stop,
        _ => {
            return (
                StatusCode::BAD_REQUEST,
                axum::Json(
                    serde_json::json!({"ok": false, "error": "decision 只能是 arm/run/skip/stop"}),
                ),
            )
                .into_response()
        }
    };
    if decision == crate::ai::agent::Decision::Stop && payload.step.is_none() {
        // 「停止」任何时候都有效：哪怕当前没有待审批的命令，
        // 也要把整个任务叫停（模型流 / 等命令 / 宽限期都算）。
        run.cancel();
        let _ = state
            .ai
            .audit
            .record(&run.id, None, super::audit::Action::Stop, None)
            .await;

        return axum::Json(serde_json::json!({
            "ok": true,
            // acted=false 表示没有待审批命令，但取消标记已经设置好了
            "data": {"cancelled": true},
        }))
        .into_response();
    }
    match run.decide_confirmed(
        payload.step,
        decision,
        payload.command,
        payload.confirm_token.as_deref(),
    ) {
        Ok(()) => axum::Json(serde_json::json!({"ok":true})).into_response(),
        Err(code) => decision_error(code),
    }
}

fn decision_error(code: &'static str) -> Response {
    let (status, message) = match code {
        "confirm_required" => (
            StatusCode::CONFLICT,
            "本命令需要再次确认，确认已失效或命令已变动",
        ),
        "invalid_command" => (StatusCode::BAD_REQUEST, "修改后的命令无效或属于高危操作"),
        "unavailable" => (StatusCode::SERVICE_UNAVAILABLE, "无法安全分配确认标识"),
        _ => (StatusCode::CONFLICT, "没有待审批的命令（可能已超时）"),
    };
    (
        status,
        axum::Json(serde_json::json!({"ok":false,"error":message,"code":code})),
    )
        .into_response()
}

async fn ai_audit(State(state): State<Arc<AppState>>) -> Response {
    axum::Json(serde_json::json!({"ok":true,"data":state.ai.audit.view()})).into_response()
}

/// 严格模式（`require_admin = true`，安装向导默认开启）下，
/// **必须**拿到 `X-Trim-Isadmin: true` 才放行：
/// 拿不到标记就等于无法证明调用者是管理员，不能因为「有用户名」就放行。
/// 否则「严格校验管理员身份」这个开关等于形同虚设——任何能访问到 socket
/// 的人只要伪造一个用户名头就能拿到 root shell。

/// 把 AI 相关路由挂到 api 路由树上。
///
/// 管理员校验由 `web::router` 统一加一次，这里不再重复包一层中间件。
pub fn register_routes(
    api: Router<Arc<AppState>>,
    _state: Arc<AppState>,
    prefix: &str,
) -> Router<Arc<AppState>> {
    api.route(
        &format!("{}/api/ai/config", prefix),
        get(ai_get_config).post(ai_set_config),
    )
    .route(&format!("{}/api/ai/audit", prefix), get(ai_audit))
    .route(
        &format!("{}/api/ai/history", prefix),
        get(ai_history_list).delete(ai_history_clear),
    )
    .route(
        &format!("{}/api/ai/history/{{id}}", prefix),
        get(ai_history_get).delete(ai_history_delete),
    )
    .route(
        &format!("{}/api/ai/agent", prefix),
        axum::routing::post(ai_agent_start),
    )
    .route(
        &format!("{}/api/ai/agent/decide", prefix),
        axum::routing::post(ai_agent_decide),
    )
    .route(
        &format!("{}/api/ai/agent/resume", prefix),
        axum::routing::post(ai_agent_resume),
    )
    .route(
        &format!("{}/api/ai/memory", prefix),
        get(ai_get_memory).post(ai_set_memory),
    )
    .route(
        &format!("{}/api/ai/test", prefix),
        axum::routing::post(ai_test_config),
    )
}
