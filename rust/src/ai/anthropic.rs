//! Anthropic Messages adapter. Provider input is never a terminal instruction:
//! only a fully closed tool_use round can reach the usual proposal/approval path.
//! https://platform.claude.com/docs/en/build-with-claude/streaming
//! https://platform.claude.com/docs/en/agents-and-tools/tool-use/handle-tool-calls
use super::{tool_wire::parse_tool_fragment, AiConfig, ModelLine, StreamDelta, StreamEvent};
use serde_json::{json, Value};
use std::{fmt, io};
use tokio::{
    io::{AsyncBufReadExt, AsyncRead, AsyncReadExt, BufReader},
    sync::mpsc::Sender,
};

const MALFORMED: &str = "Anthropic 消息格式或事件顺序不正确，本轮未执行。";
const LARGE: &str = "Anthropic 响应超过安全大小上限，本轮未执行。";
const MAX_CONTENT: usize = 2 * 1024 * 1024;
const MAX_EVENT: usize = 4 * 1024 * 1024;

pub(super) fn url(base: &str) -> String {
    let b = base.trim_end_matches('/');
    if b.ends_with("/v1/messages") {
        b.to_owned()
    } else if b.ends_with("/v1") {
        format!("{b}/messages")
    } else {
        format!("{b}/v1/messages")
    }
}

/// Hidden turn-local blocks preserve provider signatures byte-for-byte; they are
/// never accepted in client history, persisted, shown to the user, or sent to OpenAI.
pub(super) fn request(cfg: &AiConfig, history: &[Value], tools: bool) -> Value {
    let mut system = Vec::new();
    let mut messages = Vec::<Value>::new();
    for m in history {
        let content = m["content"].as_str().unwrap_or("");
        let (role, blocks) = match m["role"].as_str() {
            Some("system") => {
                if !content.is_empty() {
                    system.push(content);
                }
                continue;
            }
            Some("user" | "assistant") => {
                let role = m["role"].as_str().unwrap();
                let blocks = if role == "assistant" && m["anthropic_blocks"].is_array() {
                    m["anthropic_blocks"].as_array().unwrap().clone()
                } else if content.trim().is_empty() {
                    continue;
                } else {
                    vec![json!({"type":"text","text":content})]
                };
                (role, blocks)
            }
            Some("tool") => (
                "user",
                vec![
                    json!({"type":"tool_result","tool_use_id":m["tool_call_id"],"content":content}),
                ],
            ),
            _ => continue,
        };
        // An imported conversation can have an orphan assistant prefix. Never
        // invent a user turn to make it actionable.
        if messages.is_empty() && role != "user" {
            continue;
        }
        if let Some(previous) = messages.last_mut().filter(|p| p["role"] == role) {
            previous["content"].as_array_mut().unwrap().extend(blocks);
        } else {
            messages.push(json!({"role":role,"content":blocks}));
        }
    }
    let mut body = json!({"model":cfg.model,"max_tokens":cfg.max_tokens,"messages":messages,"stream":cfg.stream});
    if tools {
        system.push("本接口仅使用原生 execute_command 工具提交命令，不要输出 XML、DSML 或伪造工具结果。每次只提议一条命令，等待真实工具结果。");
        body["tools"] = json!([{"name":"execute_command","description":"提交单条终端命令供用户确认，等待真实结果。",
            "input_schema":{"type":"object","properties":{"command":{"type":"string"},"purpose":{"type":"string"}},"required":["command"],"additionalProperties":false}}]);
        body["tool_choice"] = json!({"type":"auto","disable_parallel_tool_use":true});
    }
    if !system.is_empty() {
        body["system"] = json!(system.join("\n\n"));
    }
    body
}

type ResultS<T> = Result<T, &'static str>;
fn str_field<'a>(v: &'a Value, k: &str) -> ResultS<&'a str> {
    v[k].as_str().ok_or(MALFORMED)
}
fn err_delta(s: impl Into<String>) -> StreamDelta {
    StreamDelta {
        error: Some(s.into()),
        ..Default::default()
    }
}
fn value(k: &str, v: &str) -> StreamDelta {
    let mut d = StreamDelta::default();
    if k == "text" {
        d.text = v.to_owned()
    } else {
        d.reasoning = v.to_owned()
    }
    d
}

// serde_json::Value otherwise silently accepts duplicate object keys. Reject
// duplicates before interpreting either a response or fragmented tool arguments.
struct Unique(Value);
impl<'de> serde::Deserialize<'de> for Unique {
    fn deserialize<D: serde::Deserializer<'de>>(de: D) -> Result<Self, D::Error> {
        struct V;
        impl<'de> serde::de::Visitor<'de> for V {
            type Value = Unique;
            fn expecting(&self, f: &mut fmt::Formatter) -> fmt::Result {
                f.write_str("JSON without duplicate keys")
            }
            fn visit_unit<E>(self) -> Result<Unique, E> {
                Ok(Unique(Value::Null))
            }
            fn visit_bool<E>(self, v: bool) -> Result<Unique, E> {
                Ok(Unique(json!(v)))
            }
            fn visit_i64<E>(self, v: i64) -> Result<Unique, E> {
                Ok(Unique(json!(v)))
            }
            fn visit_u64<E>(self, v: u64) -> Result<Unique, E> {
                Ok(Unique(json!(v)))
            }
            fn visit_f64<E>(self, v: f64) -> Result<Unique, E> {
                Ok(Unique(json!(v)))
            }
            fn visit_str<E>(self, v: &str) -> Result<Unique, E> {
                Ok(Unique(json!(v)))
            }
            fn visit_string<E>(self, v: String) -> Result<Unique, E> {
                Ok(Unique(Value::String(v)))
            }
            fn visit_seq<A: serde::de::SeqAccess<'de>>(self, mut a: A) -> Result<Unique, A::Error> {
                let mut out = Vec::new();
                while let Some(Unique(v)) = a.next_element()? {
                    out.push(v)
                }
                Ok(Unique(Value::Array(out)))
            }
            fn visit_map<A: serde::de::MapAccess<'de>>(self, mut a: A) -> Result<Unique, A::Error> {
                let mut out = serde_json::Map::new();
                while let Some((k, Unique(v))) = a.next_entry::<String, Unique>()? {
                    if out.insert(k, v).is_some() {
                        return Err(serde::de::Error::custom("duplicate key"));
                    }
                }
                Ok(Unique(Value::Object(out)))
            }
        }
        de.deserialize_any(V)
    }
}
fn unique(s: &str) -> ResultS<Value> {
    serde_json::from_str::<Unique>(s)
        .map(|v| v.0)
        .map_err(|_| MALFORMED)
}

#[derive(Default)]
struct Decoder {
    probe: bool,
    started: bool,
    ended: bool,
    reason: Option<String>,
    blocks: Vec<Value>,
    current: Option<Value>,
    partial: String,
    size: usize,
    tool: bool,
}
impl Decoder {
    fn track(&mut self, n: usize) -> ResultS<()> {
        self.size = self.size.saturating_add(n);
        if self.size > MAX_CONTENT {
            Err(LARGE)
        } else {
            Ok(())
        }
    }
    fn start(&mut self, b: &Value) -> ResultS<Option<StreamDelta>> {
        if self.current.is_some() || self.blocks.len() >= 256 {
            return Err(MALFORMED);
        }
        let d = match str_field(b, "type")? {
            "text" => {
                let t = str_field(b, "text")?;
                Some(value("text", t))
            }
            "thinking" => {
                let t = str_field(b, "thinking")?;
                if b.get("signature").is_some_and(|s| !s.is_string()) {
                    return Err(MALFORMED);
                }
                Some(value("thinking", t))
            }
            "redacted_thinking" => {
                str_field(b, "data")?;
                None
            }
            "tool_use" => {
                if self.probe {
                    return Err("Anthropic 连接测试返回了意外的工具调用，未验证连接。");
                }
                if self.tool
                    || str_field(b, "name")? != "execute_command"
                    || str_field(b, "id")?.is_empty()
                    || !b["input"].is_object()
                {
                    return Err("Anthropic 返回未知、并行或不完整的工具调用，本轮未执行。");
                }
                self.tool = true;
                None
            }
            _ => return Err("不支持的 Anthropic 内容块，本轮未执行。"),
        };
        self.track(b.to_string().len())?;
        self.current = Some(b.clone());
        Ok(d)
    }
    fn delta(&mut self, d: &Value) -> ResultS<Option<StreamDelta>> {
        let ty = str_field(d, "type")?;
        let (block, key, input) = match ty {
            "text_delta" => ("text", "text", str_field(d, "text")?),
            "thinking_delta" => ("thinking", "thinking", str_field(d, "thinking")?),
            "signature_delta" => ("thinking", "signature", str_field(d, "signature")?),
            "input_json_delta" => ("tool_use", "input", str_field(d, "partial_json")?),
            _ => return Err(MALFORMED),
        };
        self.track(input.len())?;
        let b = self.current.as_mut().ok_or(MALFORMED)?;
        if b["type"] != block
            || (key == "thinking" && b["signature"].as_str().is_some_and(|s| !s.is_empty()))
        {
            return Err(MALFORMED);
        }
        if key == "input" {
            if !b["input"].as_object().is_some_and(|o| o.is_empty())
                || self.partial.len() + input.len() > 64 * 1024
            {
                return Err(MALFORMED);
            }
            self.partial.push_str(input);
        } else {
            if key == "signature" && b.get(key).is_none() {
                b[key] = json!("")
            }
            if let Value::String(s) = &mut b[key] {
                s.push_str(input)
            } else {
                return Err(MALFORMED);
            }
        }
        Ok(if matches!(key, "text" | "thinking") {
            Some(value(key, input))
        } else {
            None
        })
    }
    fn close(&mut self) -> ResultS<()> {
        let mut b = self.current.take().ok_or(MALFORMED)?;
        if !self.partial.is_empty() {
            b["input"] = unique(&self.partial)?;
            self.partial.clear();
        }
        if b["type"] == "thinking" && !b["signature"].as_str().is_some_and(|s| !s.is_empty()) {
            return Err("Anthropic 思考块缺少签名，无法安全继续该回合。");
        }
        self.blocks.push(b);
        Ok(())
    }
    fn finish(&mut self, reason: &str) -> ResultS<StreamDelta> {
        if self.current.is_some() || self.ended || !self.started {
            return Err(MALFORMED);
        }
        let tool = match reason {
            "tool_use" if self.tool => {
                let b = self
                    .blocks
                    .iter()
                    .find(|b| b["type"] == "tool_use")
                    .ok_or(MALFORMED)?;
                if !b["input"].is_object() {
                    return Err(MALFORMED);
                }
                parse_tool_fragment(
                    &json!({"tool_calls":[{"id":b["id"],"type":"function","function":{"name":b["name"],"arguments":b["input"].to_string()}}]}),
                    false,
                )?
            }
            "end_turn" | "stop_sequence" if !self.tool => None,
            "refusal" => return Err("模型拒绝了请求；本轮未执行任何命令。"),
            // This is reached only after fully validated content and a
            // complete message_stop (or non-streaming Message). Never accept it
            // on a command round, or when any tool was proposed.
            "max_tokens" if self.probe && !self.tool => None,
            "max_tokens" => {
                return Err("模型达到最大回复长度；本轮未执行。请提高最大回复长度后重试。")
            }
            _ => return Err("Anthropic 回合没有正常结束，本轮未执行。"),
        };
        self.ended = true;
        Ok(StreamDelta {
            tool,
            done: true,
            probe_limited: reason == "max_tokens",
            tool_finished: self.tool,
            text_finished: !self.tool,
            anthropic_blocks: Some(std::mem::take(&mut self.blocks)),
            private_bytes: self.size,
            ..Default::default()
        })
    }
    fn event(&mut self, v: &Value) -> ResultS<Option<StreamDelta>> {
        let ty = str_field(v, "type")?;
        if ty == "error" {
            return Ok(Some(err_delta(
                v.pointer("/error/message")
                    .and_then(Value::as_str)
                    .unwrap_or("Anthropic 接口返回错误"),
            )));
        }
        if ty == "ping" {
            return Ok(None);
        }
        if self.ended {
            return Err(MALFORMED);
        }
        if ty == "message_start" {
            if self.started
                || v.pointer("/message/role").and_then(Value::as_str) != Some("assistant")
                || !v
                    .pointer("/message/content")
                    .and_then(Value::as_array)
                    .is_some_and(Vec::is_empty)
            {
                return Err(MALFORMED);
            }
            self.started = true;
            return Ok(None);
        }
        if !self.started {
            return Err(MALFORMED);
        }
        if ty.starts_with("content_block_")
            && (v["index"].as_u64() != Some(self.blocks.len() as u64) || self.reason.is_some())
        {
            return Err(MALFORMED);
        }
        match ty {
            "content_block_start" => self.start(&v["content_block"]),
            "content_block_delta" => self.delta(&v["delta"]),
            "content_block_stop" => {
                self.close()?;
                Ok(None)
            }
            "message_delta" => {
                if self.current.is_some() || self.reason.is_some() {
                    return Err(MALFORMED);
                }
                self.reason = Some(str_field(&v["delta"], "stop_reason")?.to_owned());
                Ok(None)
            }
            "message_stop" => {
                let r = self.reason.take().ok_or(MALFORMED)?;
                self.finish(&r).map(Some)
            }
            _ => Err(MALFORMED), // Do not accept a future action-bearing event as harmless metadata.
        }
    }
    fn full(&mut self, v: &Value) -> ResultS<Vec<StreamDelta>> {
        if v["type"] == "error" {
            return self.event(v).map(|v| v.into_iter().collect());
        }
        if v["type"] != "message" || v["role"] != "assistant" {
            return Err(MALFORMED);
        }
        self.started = true;
        let mut out = Vec::new();
        for b in v["content"].as_array().ok_or(MALFORMED)? {
            if let Some(d) = self.start(b)? {
                out.push(d)
            }
            self.close()?;
        }
        out.push(self.finish(str_field(v, "stop_reason")?)?);
        Ok(out)
    }
}

pub(super) async fn relay(
    stdout: impl AsyncRead + Unpin,
    stream: bool,
    probe: bool,
    tx: &Sender<StreamEvent>,
) -> io::Result<()> {
    let invalid = |s: &str| io::Error::new(io::ErrorKind::InvalidData, s.to_owned());
    let send = |d| tx.send(StreamEvent::Line(ModelLine::Anthropic(d)));
    let mut decoder = Decoder { probe, ..Default::default() };
    let mut input = BufReader::new(stdout).take(if stream {
        32 * 1024 * 1024 + 1
    } else {
        MAX_EVENT as u64 + 1
    });
    if !stream {
        let mut text = String::new();
        input.read_to_string(&mut text).await?;
        if input.limit() == 0 {
            return Err(invalid(LARGE));
        }
        for d in decoder
            .full(&unique(&text).map_err(invalid)?)
            .map_err(invalid)?
        {
            if send(d).await.is_err() {
                break;
            }
        }
        return Ok(());
    }
    let mut data = String::new();
    let mut name = String::new();
    loop {
        let mut line = String::new();
        let n = (&mut input)
            .take(MAX_EVENT as u64 + 1)
            .read_line(&mut line)
            .await?;
        if input.limit() == 0 || n > MAX_EVENT {
            return Err(invalid(LARGE));
        }
        let line = line.trim_end_matches(['\r', '\n']);
        if n == 0 {
            // SSE dispatch requires an actual blank line, not just TCP EOF.
            if !data.is_empty() || !name.is_empty() {
                return Err(invalid("Anthropic SSE 帧被截断，本轮未执行。"));
            }
            break;
        }
        if line.is_empty() {
            if !data.is_empty() {
                let v = unique(data.trim()).map_err(invalid)?;
                if !name.is_empty() && v["type"] != name {
                    return Err(invalid(MALFORMED));
                }
                if let Some(d) = decoder.event(&v).map_err(invalid)? {
                    let error = d.error.is_some();
                    if send(d).await.is_err() || error {
                        return Ok(());
                    }
                }
            }
            data.clear();
            name.clear();
        } else if let Some(s) = line.strip_prefix("data:") {
            if data.len() + s.len() + 1 > MAX_EVENT {
                return Err(invalid(LARGE));
            }
            data.push_str(s.strip_prefix(' ').unwrap_or(s));
            data.push('\n');
        } else if let Some(s) = line.strip_prefix("event:") {
            if !name.is_empty() {
                return Err(invalid(MALFORMED));
            }
            name = s.trim().to_owned();
        } else if line.starts_with(':') || line.starts_with("id:") || line.starts_with("retry:") {
            continue;
        } else if line.trim_start().starts_with('{') && data.is_empty() {
            // JSON errors are common when the server rejects an SSE request.
            let mut raw = line.to_owned();
            let budget = MAX_EVENT.saturating_sub(raw.len()) as u64;
            let mut rest = (&mut input).take(budget + 1);
            rest.read_to_string(&mut raw).await?;
            if rest.limit() == 0 || raw.len() > MAX_EVENT {
                return Err(invalid(LARGE));
            }
            let v = unique(raw.trim()).map_err(invalid)?;
            if v["type"] != "error" {
                return Err(invalid(MALFORMED));
            }
            if let Some(d) = decoder.event(&v).map_err(invalid)? {
                let _ = send(d).await;
            }
            return Ok(());
        } else {
            return Err(invalid(MALFORMED));
        }
    }
    if !decoder.ended {
        return Err(invalid(
            "Anthropic 事件流提前结束，未收到完整 message_stop，本轮未执行。",
        ));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ai::{AiStore, NativeToolRound};
    #[test]
    fn explicit_protocol_endpoints_and_saved_key_binding() {
        let old: AiConfig = serde_json::from_value(json!({"baseUrl":"https://proxy.test/v1","model":"claude-but-openai-compatible","apiKey":"old"})).unwrap();
        assert!(!old.is_anthropic());
        for base in [
            "https://p.test/gw",
            "https://p.test/gw/v1",
            "https://p.test/gw/v1/messages/",
        ] {
            assert_eq!(url(base), "https://p.test/gw/v1/messages");
        }
        let store = AiStore::load(None);
        store
            .update(&json!({"baseUrl":"https://proxy.test/v1","apiKey":"old","model":"same"}))
            .unwrap();
        assert!(store.update(&json!({"protocol":"anthropic"})).is_err());
        for bad in [json!(null), json!("claude"), json!(false)] {
            assert!(store.update(&json!({"protocol":bad})).is_err());
        }
        let cfg = store
            .update(&json!({"protocol":"anthropic","apiKey":"fresh","reasoningEffort":"max"}))
            .unwrap();
        assert_eq!(cfg.public_view()["protocol"], "anthropic");
        assert_eq!(cfg.public_view()["reasoningEffort"], "");
        assert_eq!(serde_json::to_value(&cfg).unwrap()["protocol"], "anthropic");
        assert!(store
            .update(&json!({"baseUrl":"https://proxy.test/v1/messages/"}))
            .is_ok());
        assert!(store
            .update(&json!({"protocol":"openai","apiKey":""}))
            .is_err());
        let mut probe = cfg.clone();
        assert!(probe
            .apply_provider(Some(super::super::ProviderProtocol::Openai), None, None)
            .is_err());
        assert!(probe
            .apply_provider(None, Some("https://elsewhere.test"), None)
            .is_err());
        assert_eq!(probe.api_key, "fresh");
        let probe = super::super::request_body(
            &cfg,
            &[
                json!({"role":"system","content":"system-prompt"}),
                json!({"role":"user","content":"ping"}),
            ],
        );
        assert_eq!(probe["system"], "system-prompt");
        assert_eq!(probe["messages"][0]["role"], "user");
        for field in [
            "tools",
            "thinking",
            "temperature",
            "reasoning_effort",
            "tool_choice",
        ] {
            assert!(probe.get(field).is_none());
        }
        let conf =
            super::super::write_curl_conf(&cfg, "https://proxy.test/v1/messages", 5).unwrap();
        let file = std::fs::read_to_string(&conf.0).unwrap();
        assert!(
            file.contains("x-api-key: fresh")
                && file.contains("anthropic-version: 2023-06-01")
                && !file.contains("Authorization:")
        );
    }
    fn block_msg(blocks: Value, reason: &str) -> Value {
        json!({"type":"message","role":"assistant","content":blocks,"stop_reason":reason})
    }
    #[test]
    fn signed_mixed_content_pairs_exactly_one_tool_result() {
        let blocks = json!([
            {"type":"thinking","thinking":"fixture reasoning","signature":"sig_A/=="},
            {"type":"redacted_thinking","data":"opaque/=="},
            {"type":"text","text":"one fixture"},
            {"type":"tool_use","id":"toolu-1","name":"execute_command","input":{"command":"printf fixture","purpose":"测试"}}
        ]);
        let mut round = NativeToolRound::default();
        for d in Decoder::default()
            .full(&block_msg(blocks.clone(), "tool_use"))
            .unwrap()
        {
            round.push(&d).unwrap();
        }
        let proposal = round.finish("one fixture").unwrap().unwrap();
        assert!(proposal.command.needs_approval);
        let cfg = AiConfig::default();
        let out = request(
            &cfg,
            &[
                json!({"role":"user","content":"verify"}),
                proposal.assistant_message("one fixture"),
                proposal.result_message("ok"),
            ],
            true,
        );
        assert_eq!(out["messages"][1]["content"], blocks);
        assert_eq!(
            out["messages"][2],
            json!({"role":"user","content":[{"type":"tool_result","tool_use_id":"toolu-1","content":"ok"}]})
        );
        assert_eq!(
            out["tools"][0]["input_schema"]["additionalProperties"],
            false
        );
        assert_eq!(out["tool_choice"]["disable_parallel_tool_use"], true);
    }
    fn start() -> Value {
        json!({"type":"message_start","message":{"role":"assistant","content":[]}})
    }
    fn open(i: u64, b: Value) -> Value {
        json!({"type":"content_block_start","index":i,"content_block":b})
    }
    fn delta(i: u64, d: Value) -> Value {
        json!({"type":"content_block_delta","index":i,"delta":d})
    }
    #[test]
    fn strict_sequence_and_failure_reasons() {
        let mut d = Decoder::default();
        assert!(d.event(&json!({"type":"message_stop"})).is_err());
        d.event(&start()).unwrap();
        assert!(d.event(&start()).is_err());
        assert!(d
            .event(&json!({"type":"content_block_unknown","index":0}))
            .is_err());
        let b = json!({"type":"thinking","thinking":""});
        d.event(&open(0, b)).unwrap();
        assert!(d
            .event(&delta(1, json!({"type":"thinking_delta","thinking":"x"})))
            .is_err());
        d.event(&delta(
            0,
            json!({"type":"thinking_delta","thinking":"valid"}),
        ))
        .unwrap();
        d.event(&delta(
            0,
            json!({"type":"signature_delta","signature":"sig"}),
        ))
        .unwrap();
        assert!(d
            .event(&delta(
                0,
                json!({"type":"thinking_delta","thinking":"late"})
            ))
            .is_err());
        d.event(&json!({"type":"content_block_stop","index":0}))
            .unwrap();
        for reason in ["refusal", "max_tokens", "pause_turn", "tool_use"] {
            assert!(Decoder::default()
                .full(&block_msg(json!([{"type":"text","text":"x"}]), reason))
                .is_err());
        }
        for i in [r#"{"c":1,"c":2}"#, r#"{"c":{"a":1,"a":2}}"#, r#"{"x":"#] {
            assert!(unique(i).is_err());
        }
        let tool =
            json!({"type":"tool_use","name":"execute_command","id":"id","input":{"command":"pwd"}});
        assert!(Decoder::default()
            .full(&block_msg(json!([tool.clone(), tool.clone()]), "tool_use"))
            .is_err());
        assert!(Decoder::default()
            .full(&block_msg(json!([tool]), "end_turn"))
            .is_err());
    }
    #[tokio::test]
    async fn token_limited_probe_is_not_an_agent_completion() {
        let events = [
            start(),
            open(0, json!({"type":"thinking","thinking":"","signature":""})),
            delta(0, json!({"type":"thinking_delta","thinking":"all probe tokens spent here"})),
            delta(0, json!({"type":"signature_delta","signature":"fixture-sig"})),
            json!({"type":"content_block_stop","index":0}),
            json!({"type":"message_delta","delta":{"stop_reason":"max_tokens"}}),
            json!({"type":"message_stop"}),
        ];
        let wire: String = events.iter().map(|e| format!("event: {}\ndata: {e}\n\n",e["type"].as_str().unwrap())).collect();
        let (tx, mut rx) = tokio::sync::mpsc::channel(16);
        relay(wire.as_bytes(), true, true, &tx).await.unwrap();
        drop(tx);
        let mut limited = false;
        while let Some(StreamEvent::Line(l)) = rx.recv().await {
            let d = l.into_delta().unwrap();
            assert!(d.text.is_empty() && d.tool.is_none() && d.error.is_none());
            if d.done {
                assert!(d.probe_limited);
                limited = true;
            }
        }
        assert!(limited);
        for (raw, probe) in [(wire.as_str(), false), (wire.trim_end(), true)] {
            let (tx, _rx) = tokio::sync::mpsc::channel(16);
            assert!(relay(raw.as_bytes(), true, probe, &tx).await.is_err());
        }
        // The probe-only exception cannot admit action-bearing responses.
        let mut d = Decoder { probe: true, ..Default::default() };
        assert!(d.full(&block_msg(json!([{"type":"tool_use","id":"toolu-x",
            "name":"execute_command","input":{"command":"printf fixture"}}]), "max_tokens")).is_err());
    }

    #[tokio::test]
    async fn sse_requires_final_blank_line_as_well_as_stop() {
        let events = [
            start(),
            open(0, json!({"type":"text","text":"ok"})),
            json!({"type":"content_block_stop","index":0}),
            json!({"type":"message_delta","delta":{"stop_reason":"end_turn"}}),
            json!({"type":"message_stop"}),
        ];
        let wire: String = events
            .iter()
            .map(|e| {
                format!(
                    "event: {}\r\ndata: {e}\r\n\r\n",
                    e["type"].as_str().unwrap()
                )
            })
            .collect();
        for bad in [
            wire.trim_end().to_owned(),
            wire.trim_end_matches(
                "event: message_stop\r\ndata: {\"type\":\"message_stop\"}\r\n\r\n",
            )
            .to_owned(),
        ] {
            let mut d = Decoder::default();
            assert!(d.event(&json!({"type":"message_stop"})).is_err());
            let (tx, rx) = tokio::sync::mpsc::channel(16);
            assert!(relay(bad.as_bytes(), true, false, &tx).await.is_err());
            drop(rx);
        }
        let (tx, mut rx) = tokio::sync::mpsc::channel(16);
        relay(wire.as_bytes(), true, false, &tx).await.unwrap();
        drop(tx);
        let mut done = false;
        while let Some(StreamEvent::Line(l)) = rx.recv().await {
            done |= l.into_delta().unwrap().done
        }
        assert!(done);
    }
}
