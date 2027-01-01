//! Translate provider wire formats into *proposals*. No command is run here.
//! A call/result pair stays intact when sent back to Chat Completions.
use super::{classify_for_exec, ExtractedCommand, StreamDelta};
use serde::Deserialize;
use serde_json::{json, Value};

const TOOL: &str = "execute_command";
const MAX_ARGS: usize = 64 * 1024;
const MAX_REASON: usize = 1024 * 1024;
const INVALID: &str = "模型返回了不完整或混杂的工具调用，本轮没有执行命令。请重试。";

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Args {
    command: String,
    #[serde(default)]
    purpose: String,
}

fn proposal(args: &Args) -> Result<ExtractedCommand, &'static str> {
    let has_ctl = |value: &str| {
        value
            .chars()
            .any(|c| c.is_control() && !matches!(c, '\t' | '\n'))
    };
    // Retain strict structural checks here. Never normalize the command:
    // the dispatcher distinguishes recoverable syntax from a runnable line.
    // Escapes other than whitespace are malformed provider data; fail closed.
    if args.command.len() > MAX_ARGS || args.purpose.len() > 2048 {
        return Err("工具参数超过协议大小限制，未执行。");
    }
    if args.command.chars().any(|c| c.is_control() && !matches!(c, '\t' | '\r' | '\n'))
        || has_ctl(&args.purpose)
    {
        return Err("工具参数包含不允许的控制字符，未执行。");
    }
    let mut result = classify_for_exec(&args.command);
    result.command = args.command.clone(); // Do not XML-unescape or otherwise rewrite JSON/DSML arguments.
    result.purpose = args.purpose.clone();
    result.needs_approval = true;
    Ok(result)
}

#[derive(Debug, Default)]
pub struct ToolFragment {
    id: Option<String>,
    name: Option<String>,
    arguments: String,
}

pub fn parse_tool_fragment(
    v: &Value,
    streamed: bool,
) -> Result<Option<ToolFragment>, &'static str> {
    if !v.is_object() {
        return Err(INVALID);
    }
    if v.get("function_call").is_some_and(|x| !x.is_null()) {
        return Err("上游返回了未经声明的旧式 function_call，已停止执行。");
    }
    let Some(calls) = v.get("tool_calls").filter(|x| !x.is_null()) else {
        return Ok(None);
    };
    let calls = calls.as_array().ok_or(INVALID)?;
    if calls.is_empty() {
        return Ok(None);
    }
    if calls.len() != 1 {
        return Err("每步仅支持一个工具调用，未执行这批并行调用。");
    }
    let call = &calls[0];
    if !call.is_object()
        || (streamed || call.get("index").is_some()) && call["index"].as_u64() != Some(0)
    {
        return Err("工具索引不明确或存在并行调用，本轮未执行。");
    }
    let string = |x: Option<&Value>| -> Result<Option<String>, &'static str> {
        x.filter(|x| !x.is_null())
            .map(|s| s.as_str().map(str::to_owned).ok_or(INVALID))
            .transpose()
    };
    if string(call.get("type"))?.is_some_and(|s| s != "function") {
        return Err(INVALID);
    }
    if call
        .get("function")
        .is_some_and(|f| !f.is_null() && !f.is_object())
    {
        return Err(INVALID);
    }
    Ok(Some(ToolFragment {
        id: string(call.get("id"))?,
        name: string(call.pointer("/function/name"))?,
        arguments: string(call.pointer("/function/arguments"))?.unwrap_or_default(),
    }))
}

impl StreamDelta {
    pub fn tool_bytes(&self) -> usize {
        self.private_bytes + self.tool.as_ref().map_or(0, |f| {
            1 + f.id.as_ref().map_or(0, String::len)
                + f.name.as_ref().map_or(0, String::len)
                + f.arguments.len()
        })
    }
}

#[derive(Default)]
pub struct NativeToolRound {
    id: String,
    name: String,
    args: String,
    reasoning: String,
    anthropic_blocks: Option<Vec<Value>>,
    seen: bool,
    stopped: bool,
    text_stop: bool,
}

pub struct ApprovedProposal {
    anthropic_blocks: Option<Vec<Value>>,
    pub command: ExtractedCommand,
    pub id: String,
    args: String,
    reasoning: String,
}

fn model_text(text: &str, reasoning: &str) -> Value {
    let mut msg = json!({"role":"assistant","content":text});
    if !reasoning.is_empty() {
        msg["reasoning_content"] = json!(reasoning);
    }
    msg
}

impl ApprovedProposal {
    pub fn assistant_message(&self, text: &str) -> Value {
        let mut msg = model_text(text, &self.reasoning);
        if let Some(b) = &self.anthropic_blocks { msg["anthropic_blocks"] = json!(b); }
        msg["tool_calls"] = json!([{"id":self.id,"type":"function",
            "function":{"name":TOOL,"arguments":self.args}}]);
        msg
    }
    pub fn result_message(&self, output: &str) -> Value {
        json!({"role":"tool","tool_call_id":self.id,"content":output})
    }
}

impl NativeToolRound {
    pub fn push(&mut self, d: &StreamDelta) -> Result<(), &'static str> {
        if d.error.is_some()
            || (self.stopped || self.text_stop)
                && (d.tool.is_some()
                    || !d.text.is_empty()
                    || !d.reasoning.is_empty()
                    || d.tool_finished
                    || d.text_finished)
        {
            return Err(INVALID);
        }
        if self.reasoning.len() + d.reasoning.len() > MAX_REASON {
            return Err("本轮模型思考内容过长，未执行。");
        }
        if let Some(b) = &d.anthropic_blocks {
            if self.anthropic_blocks.is_some() { return Err(INVALID); }
            self.anthropic_blocks = Some(b.clone());
        }
        self.reasoning.push_str(&d.reasoning);
        if let Some(f) = &d.tool {
            self.seen = true;
            if let Some(id) = &f.id {
                if id.is_empty()
                    || id.len() > 256
                    || id.chars().any(char::is_control)
                    || !self.id.is_empty() && &self.id != id
                {
                    return Err(INVALID);
                }
                self.id.clone_from(id);
            }
            if let Some(name) = &f.name {
                if self.name.len() + name.len() > TOOL.len() {
                    return Err(INVALID);
                }
                self.name.push_str(name);
            }
            if self.args.len() + f.arguments.len() > MAX_ARGS {
                return Err(INVALID);
            }
            self.args.push_str(&f.arguments);
        }
        self.stopped |= d.tool_finished;
        self.text_stop |= d.text_finished;
        Ok(())
    }
    pub fn text_message(&self, text: &str) -> Value {
        let mut m = model_text(text, &self.reasoning);
        if let Some(b) = &self.anthropic_blocks { m["anthropic_blocks"] = json!(b); }
        m
    }
    pub fn finish(self, text: &str) -> Result<Option<ApprovedProposal>, &'static str> {
        if !self.seen && !self.stopped {
            if dsml_marker(text).is_some() && !self.text_stop {
                return Err(INVALID);
            }
            return Ok(None);
        }
        if !self.seen
            || !self.stopped
            || self.name != TOOL
            || self.id.is_empty()
            || self.text_stop
            || dsml_marker(text).is_some()
            || text.contains("```")
            || text.contains("~~~")
            || super::protocol::PROTOCOL_TAGS
                .iter()
                .any(|tag| text.to_ascii_lowercase().contains(&format!("<{tag}")))
        {
            return Err(INVALID);
        }
        let args: Args = serde_json::from_str(&self.args).map_err(|_| INVALID)?;
        Ok(Some(ApprovedProposal {
            anthropic_blocks: self.anthropic_blocks,
            command: proposal(&args)?,
            id: self.id,
            args: self.args,
            reasoning: self.reasoning,
        }))
    }
}

fn space(s: &str) -> &str {
    s.trim_start_matches([' ', '\t'])
}
fn bar(s: &str) -> Option<&str> {
    s.strip_prefix('|').or_else(|| s.strip_prefix('｜'))
}
fn prefix(s: &str) -> Option<(&str, bool)> {
    let s = space(s.strip_prefix('<')?);
    let (s, closed) = s.strip_prefix('/').map_or((s, false), |s| (space(s), true));
    let s = space(bar(s)?);
    let s = space(s.strip_prefix("DSML")?);
    Some((space(bar(s)?), closed))
}
// Detection intentionally includes malformed/unknown DSML once its reserved signature is present.
// These must never fall through to the application's legacy markdown command extraction.
fn dsml_marker(s: &str) -> Option<usize> {
    s.match_indices('<').find_map(|(i, _)| {
        let after = space(&s[i + 1..]);
        let after = space(after.strip_prefix('/').unwrap_or(after));
        bar(after)
            .is_some_and(|v| space(v).starts_with("DSML"))
            .then_some(i)
    })
}
pub fn dsml_display_boundary(s: &str) -> Option<usize> {
    if let Some(i) = dsml_marker(s) {
        return Some(i);
    }
    let i = s.rfind('<')?;
    let tail = space(&s[i + 1..]);
    let tail = space(tail.strip_prefix('/').unwrap_or(tail));
    (tail.is_empty() || bar(tail).is_some_and(|v| "DSML".starts_with(space(v)))).then_some(i)
}

struct Tag<'a> {
    name: &'a str,
    attrs: Vec<(&'a str, &'a str)>,
    closing: bool,
}
fn tag<'a>(s: &mut &'a str) -> Result<Tag<'a>, &'static str> {
    let (rest, closing) = prefix(s).ok_or(INVALID)?;
    let (t, next) = rest.split_once('>').ok_or(INVALID)?;
    let n = t
        .bytes()
        .take_while(|c| c.is_ascii_lowercase() || *c == b'_')
        .count();
    if n == 0 || t.len() > 256 {
        return Err(INVALID);
    }
    let mut a = &t[n..];
    let mut attrs = Vec::new();
    while !a.is_empty() {
        let before = a.len();
        a = space(a);
        if a.is_empty() {
            break;
        }
        if before == a.len() || closing || attrs.len() >= 2 {
            return Err(INVALID);
        }
        let end = a.bytes().take_while(u8::is_ascii_lowercase).count();
        if end == 0 {
            return Err(INVALID);
        }
        let key = &a[..end];
        let after = space(space(&a[end..]).strip_prefix('=').ok_or(INVALID)?);
        let quote = after.chars().next().ok_or(INVALID)?;
        if !matches!(quote, '\'' | '"') {
            return Err(INVALID);
        }
        let (v, tail) = after[1..].split_once(quote).ok_or(INVALID)?;
        if attrs.iter().any(|(k, _)| *k == key) {
            return Err(INVALID);
        }
        attrs.push((key, v));
        a = tail;
    }
    *s = next;
    Ok(Tag {
        name: &t[..n],
        attrs,
        closing,
    })
}
fn close(s: &mut &str, expected: &str) -> Result<(), &'static str> {
    let t = tag(s)?;
    if t.name != expected || !t.closing {
        Err(INVALID)
    } else {
        Ok(())
    }
}
pub fn parse_dsml_proposal(text: &str) -> Result<Option<(usize, ExtractedCommand)>, &'static str> {
    let Some(i) = dsml_marker(text) else {
        return Ok(None);
    };
    let pre = &text[..i];
    if pre.contains("```")
        || pre.contains("~~~")
        || super::protocol::PROTOCOL_TAGS
            .iter()
            .any(|tag| pre.to_ascii_lowercase().contains(&format!("<{tag}")))
        || !pre
            .rsplit_once('\n')
            .map_or(pre, |(_, last)| last)
            .trim()
            .is_empty()
    {
        return Err(INVALID);
    }
    let mut s = &text[i..];
    let root = tag(&mut s)?;
    if root.closing || !matches!(root.name, "calls" | "function_calls") || !root.attrs.is_empty() {
        return Err(INVALID);
    }
    s = s.trim_start();
    let invoke = tag(&mut s)?;
    if invoke.closing || invoke.name != "invoke" || invoke.attrs != [("name", TOOL)] {
        return Err(INVALID);
    }
    let (mut cmd, mut purpose) = (None, None);
    loop {
        s = s.trim_start();
        if prefix(s).is_some_and(|(_, closed)| closed) {
            break;
        }
        let param = tag(&mut s)?;
        if param.closing
            || param.name != "parameter"
            || param.attrs.len() != 2
            || !param.attrs.contains(&("string", "true"))
        {
            return Err(INVALID);
        }
        let pos = dsml_marker(s).ok_or(INVALID)?;
        let raw = &s[..pos];
        if raw.contains("</purpose>") || raw.contains("</command>") {
            return Err(INVALID);
        }
        if raw.len() > MAX_ARGS {
            return Err(INVALID);
        }
        s = &s[pos..];
        close(&mut s, "parameter")?;
        let dest = if param.attrs.contains(&("name", "command")) {
            &mut cmd
        } else if param.attrs.contains(&("name", "purpose")) {
            &mut purpose
        } else {
            return Err(INVALID);
        };
        if dest.replace(raw).is_some() {
            return Err(INVALID);
        }
    }
    close(&mut s, "invoke")?;
    s = s.trim_start();
    close(&mut s, root.name)?;
    if !s.trim().is_empty() {
        return Err(INVALID);
    }
    let cmd = proposal(&Args {
        command: cmd.ok_or(INVALID)?.into(),
        purpose: purpose.unwrap_or("").into(),
    })?;
    Ok(Some((i, cmd)))
}

/// Legacy proposal: only the explicitly declared, complete XML envelope is a
/// request. Markdown fences (including shell examples) and prose are never commands.
pub fn parse_legacy_proposal(
    text: &str,
) -> Result<Option<(usize, ExtractedCommand)>, &'static str> {
    let lower = text.to_ascii_lowercase();
    let Some(start) = lower.find("<execute_command") else {
        return Ok(None);
    };
    let pre = &text[..start];
    let last_line = pre.rsplit('\n').next().unwrap_or("");
    if !last_line.is_empty() && (!last_line.bytes().all(|c| c == b' ') || last_line.len() >= 4)
        || pre.contains("```")
        || pre.contains("~~~")
        || dsml_marker(text).is_some()
    {
        return Err(INVALID);
    }
    if pre.contains('`')
        || lower.matches("<execute_command").count() != 1
        || lower.matches("</execute_command").count() != 1
    {
        return Err(INVALID);
    }
    // No DTD, entity expansion, nested commands, attribute syntax, guessed shell,
    // or permissive recovery. HTML entities are decoded exactly once for XML only.
    let mut pos = start;
    fn consume(text: &str, pos: &mut usize, tag: &str, closing: bool) -> bool {
        let prefix = if closing {
            format!("</{tag}")
        } else {
            format!("<{tag}")
        };
        let Some(rest) = text[*pos..].strip_prefix(&prefix) else {
            return false;
        };
        let rest = rest.trim_start_matches(|c: char| c.is_ascii_whitespace());
        let Some(after) = rest.strip_prefix('>') else {
            return false;
        };
        *pos = text.len() - after.len();
        true
    }
    if !consume(&lower, &mut pos, "execute_command", false) {
        return Err(INVALID);
    }
    let (mut cmd, mut purpose, mut approval) = (None, None, None);
    loop {
        pos += lower[pos..].len() - lower[pos..].trim_start().len();
        if consume(&lower, &mut pos, "execute_command", true) {
            break;
        }
        let (field, target) = if consume(&lower, &mut pos, "command", false) {
            ("command", &mut cmd)
        } else if consume(&lower, &mut pos, "purpose", false) {
            ("purpose", &mut purpose)
        } else if consume(&lower, &mut pos, "requires_approval", false) {
            ("requires_approval", &mut approval)
        } else {
            return Err(INVALID);
        };
        let n = lower[pos..].find(&format!("</{field}")).ok_or(INVALID)?;
        let raw = &text[pos..pos + n];
        pos += n;
        if raw.len() > MAX_ARGS || !consume(&lower, &mut pos, field, true) || target.is_some() {
            return Err(INVALID);
        }
        if [
            "<execute_command",
            "<command",
            "<purpose",
            "<requires_approval",
            "</command",
            "</purpose",
            "</requires_approval",
        ]
        .iter()
        .any(|tag| raw.to_ascii_lowercase().contains(tag))
        {
            return Err(INVALID);
        }
        *target = Some(raw);
    }
    if !text[pos..].trim().is_empty()
        || approval.is_some_and(|v| !matches!(v.trim(), "true" | "false"))
    {
        return Err(INVALID);
    }
    let decode = |s: &str| {
        s.replace("&lt;", "<")
            .replace("&gt;", ">")
            .replace("&quot;", "\"")
            .replace("&apos;", "'")
            .replace("&#39;", "'")
            .replace("&amp;", "&")
    };
    let p = proposal(&Args {
        command: decode(cmd.ok_or(INVALID)?),
        purpose: decode(purpose.unwrap_or("").trim()),
    })?;
    Ok(Some((start, p)))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ai::{
        agent_request_body, build_agent_messages, parse_sse_line, request_body,
        trim_messages_to_budget, AiConfig,
    };

    const TEXT: &str = "先检查。\n<｜DSML｜calls><｜DSML｜invoke name=\"execute_command\"><｜DSML｜parameter name=\"command\" string=\"true\">printf 'a &amp; b'</｜DSML｜parameter><｜DSML｜parameter name=\"purpose\" string=\"true\">原样显示</｜DSML｜parameter></｜DSML｜invoke></｜DSML｜calls>";

    fn delta(v: Value) -> StreamDelta {
        parse_sse_line(&format!("data: {v}")).unwrap()
    }
    fn native(message: Value, reason: &str) -> NativeToolRound {
        let mut round = NativeToolRound::default();
        let d = delta(json!({"choices":[{"message":message,"finish_reason":reason}]}));
        round.push(&d).unwrap();
        round
    }
    fn msg(args: &str) -> Value {
        json!({"content":null,"tool_calls":[{"id":"call-A","type":"function",
            "function":{"name":TOOL,"arguments":args}}]})
    }
    #[test]
    fn native_streams_arguments_in_order_and_replays_exact_call() {
        let mut r = NativeToolRound::default();
        let args = r#"{"command":"printf test","purpose":"验证字符"}"#;
        let split = args.find("test").unwrap();
        for d in [
            delta(json!({"choices":[{"delta":{"reasoning_content":"test fixture"}}]})),
            delta(
                json!({"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call-X","type":"function","function":{"name":"execute_","arguments":&args[..split]}}]}}]}),
            ),
            delta(
                json!({"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"name":"command","arguments":&args[split..]}}]},"finish_reason":"tool_calls"}]}),
            ),
            parse_sse_line("data: [DONE]").unwrap(),
        ] {
            r.push(&d).unwrap();
        }
        let call = r.finish("").unwrap().unwrap();
        assert_eq!(call.command.command, "printf test");
        assert!(call.command.needs_approval);
        let a = call.assistant_message("");
        assert_eq!(a["reasoning_content"], "test fixture");
        assert_eq!(a["tool_calls"][0]["function"]["arguments"], args);
        let t = call.result_message("skipped");
        assert_eq!(
            t,
            json!({"role":"tool","tool_call_id":"call-X","content":"skipped"})
        );
        let c = AiConfig::default();
        let messages = build_agent_messages(&c, &[a.clone(), t.clone()]);
        assert_eq!(messages[1..], [a, t]);
        assert_eq!(
            agent_request_body(&c, &messages)["tools"][0]["function"]["name"],
            TOOL
        );
        assert!(request_body(&c, &messages).get("tools").is_none());
    }
    #[test]
    fn native_rejects_unknown_ambiguous_and_truncated_proposals() {
        let args = r#"{"command":"printf test"}"#;
        let good = native(msg(args), "tool_calls").finish("").unwrap().unwrap();
        assert!(good.command.needs_approval);
        // Structurally complete but invalid PTY lines survive unchanged for the
        // one-shot correction path; they are never implicitly trimmed or run.
        for command in [" ", "pwd\n", "pwd\t", "pwd\rdate"] {
            let raw = json!({"command":command}).to_string();
            let c = native(msg(&raw), "tool_calls").finish("").unwrap().unwrap();
            assert_eq!(c.command.command, command);
        }

        for bad in [
            r#"{"command":"printf x","command":"printf y"}"#,
            r#"{"command":null}"#,
            r#"{"command":"a\u001b"}"#,
            r#"{"command":"a","requires_approval":false}"#,
            r#"{"comm"#,
        ] {
            assert!(native(msg(bad), "tool_calls").finish("").is_err(), "{bad}");
        }
        assert!(native(msg(args), "stop").finish("").is_err());
        assert!(native(msg(args), "tool_calls").finish(TEXT).is_err());
        for v in [
            json!({"tool_calls":[{"index":1,"id":"call-A"}]}),
            json!({"tool_calls":[{},{}]}),
            json!({"tool_calls":[{"index":0,"function":{"arguments":5}}]}),
            json!({"function_call":{"name":"old"}}),
        ] {
            assert!(delta(json!({"choices":[{"delta":v}]})).error.is_some());
        }
        let incomplete = NativeToolRound::default().finish(TEXT);
        assert!(incomplete.is_err());
    }
    #[tokio::test]
    async fn real_curl_round_trip_with_both_chat_completion_transports() {
        use crate::ai::{call_model_stream_with_timeout, StreamEvent};
        use tokio::{
            io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
            net::TcpListener,
        };
        for stream in [true, false] {
            let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
            let url = format!("http://{}/v1", listener.local_addr().unwrap());
            let fixture = tokio::spawn(async move {
                let (mut socket, _) = listener.accept().await.unwrap();
                let mut input = BufReader::new(&mut socket);
                let mut len = 0;
                loop {
                    let mut line = String::new();
                    assert_ne!(input.read_line(&mut line).await.unwrap(), 0);
                    if line == "\r\n" {
                        break;
                    }
                    if let Some(v) = line.to_ascii_lowercase().strip_prefix("content-length:") {
                        len = v.trim().parse::<usize>().unwrap();
                    }
                }
                assert!(len > 0 && len < 64 * 1024);
                let mut raw = vec![0; len];
                input.read_exact(&mut raw).await.unwrap();
                let body: Value = serde_json::from_slice(&raw).unwrap();
                assert_eq!(body["tools"][0]["function"]["name"], TOOL);
                assert_eq!(body["stream"], stream);
                let args = r#"{"command":"printf fixture","purpose":"确认"}"#;
                let data = if stream {
                    let first = json!({"choices":[{"delta":{"tool_calls":[{"index":0,"id":"fixture","type":"function","function":{"name":TOOL,"arguments":&args[..8]}}]}}]});
                    let second = json!({"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":&args[8..]}}]},"finish_reason":"tool_calls"}]});
                    format!("data: {first}\r\n\r\ndata: {second}\r\n\r\ndata: [DONE]\r\n\r\n")
                } else {
                    json!({"choices":[{"message":msg(args),"finish_reason":"tool_calls"}]})
                        .to_string()
                };
                let mime = if stream {
                    "text/event-stream"
                } else {
                    "application/json"
                };
                let header=format!("HTTP/1.1 200 OK\r\nContent-Type: {mime}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",data.len());
                socket.write_all(header.as_bytes()).await.unwrap();
                socket.write_all(data.as_bytes()).await.unwrap();
            });
            let cfg = AiConfig {
                base_url: url,
                api_key: "local-fixture-only".into(),
                stream,
                ..Default::default()
            };
            let body = agent_request_body(
                &cfg,
                &build_agent_messages(&cfg, &[json!({"role":"user","content":"fixture"})]),
            );
            let mut events = call_model_stream_with_timeout(&cfg, &body, 5).unwrap();
            let mut round = NativeToolRound::default();
            let mut transport_ok = false;
            while let Some(evt) = events.recv().await {
                match evt {
                    StreamEvent::Line(line) => {
                        if let Some(d) = line.into_delta() {
                            round.push(&d).unwrap();
                        }
                    }
                    StreamEvent::Finished { success, stderr } => {
                        assert!(success, "{stderr}");
                        transport_ok = true;
                        break;
                    }
                }
            }
            fixture.await.unwrap();
            assert!(transport_ok);
            let p = round.finish("").unwrap().unwrap();
            assert!(p.command.needs_approval);
            assert_eq!(p.command.command, "printf fixture");
        }
    }

    #[test]
    fn dsml_complete_known_call_is_exact_and_always_confirmed() {
        for text in [
            TEXT.to_owned(),
            TEXT.replace('｜', "|"),
            TEXT.replace('｜', " | "),
            TEXT.replace("calls>", "function_calls>"),
        ] {
            let (offset, p) = parse_dsml_proposal(&text).unwrap().unwrap();
            assert_eq!(&text[..offset], "先检查。\n");
            assert_eq!(p.command, "printf 'a &amp; b'");
            assert_eq!(p.purpose, "原样显示");
            assert!(p.needs_approval);
            for (n, _) in text[offset..].char_indices().skip(1) {
                assert_eq!(dsml_display_boundary(&text[..offset + n]), Some(offset));
            }
        }
        assert_eq!(dsml_display_boundary("a < b"), None);
    }
    #[test]
    fn dsml_rejects_malformed_example_or_mixed_invocation() {
        for text in [
            TEXT.replace("execute_command", "other"),
            TEXT.replace("name=\"purpose\"", "name=\"command\""),
            TEXT.replace("原样显示</｜DSML｜parameter>", "原样显示</purpose>"),
            TEXT.replace("</｜DSML｜calls>", ""),
            format!("{TEXT}\n```sh\npwd\n```"),
            format!("```text\n{TEXT}\n```"),
            format!("{TEXT}{TEXT}"),
            TEXT.replace("string=\"true\"", "string=\"false\""),
            TEXT.replace("DSML｜invoke", "DSML｜unknown"),
        ] {
            assert!(parse_dsml_proposal(&text).is_err(), "{text}");
        }
        assert!(parse_dsml_proposal("plain text").unwrap().is_none());
    }
    #[test]
    fn legacy_strict_single_proposal_only() {
        let xml="<execute_command> <command>printf A &amp;&amp; printf B</command><purpose>read</purpose><requires_approval>false</requires_approval></execute_command>";
        let (_, p) = parse_legacy_proposal(xml).unwrap().unwrap();
        assert!(p.needs_approval);
        assert_eq!(p.command, "printf A && printf B");
        assert_eq!(p.purpose, "read");
        let trailing = "<execute_command><command>pwd\n</command></execute_command>";
        assert_eq!(parse_legacy_proposal(trailing).unwrap().unwrap().1.command, "pwd\n");
        for text in [
            format!("{xml}{xml}"),
            format!("```xml\n{xml}\n```"),
            format!("例：`{xml}`"),
            format!("{xml}\n```sh\npwd\n```"),
            xml.replace("</command>", ""),
            xml.replace("<purpose>", "<command>second</command><purpose>"),
            xml.replace("</execute_command>", ""),
            xml.replace("<command>", "<x>"),
        ] {
            assert!(parse_legacy_proposal(&text).is_err());
        }
        assert!(parse_legacy_proposal("```sh\npwd\n```").unwrap().is_none());
    }
    #[test]
    fn large_previous_chat_cannot_evict_the_current_task() {
        let c = AiConfig {
            context_window: 8_000,
            ..Default::default()
        };
        let mut messages = vec![
            json!({"role":"user","content":"old".repeat(15_000)}),
            json!({"role":"assistant","content":"old answer"}),
            json!({"role":"user","content":"CURRENT USER REQUEST"}),
            json!({"role":"user","content":"new observation"}),
        ];
        let mut index = 2;
        crate::ai::trim_agent_messages_to_budget(&c, &mut messages, &mut index);
        assert_eq!(messages[index]["content"], "CURRENT USER REQUEST");
        assert_eq!(messages.last().unwrap()["content"], "new observation");
    }
    #[test]
    fn trimming_cannot_orphan_tool_results() {
        let c = AiConfig {
            context_window: 8_000,
            ..Default::default()
        };
        let a = native(msg(r#"{"command":"printf a"}"#), "tool_calls")
            .finish("")
            .unwrap()
            .unwrap();
        let mut messages = vec![
            json!({"role":"user","content":"start"}),
            a.assistant_message(""),
            a.result_message(&"x".repeat(40_000)),
            a.assistant_message(""),
            a.result_message("ok"),
        ];
        trim_messages_to_budget(&c, &mut messages);
        assert_eq!(messages.len(), 3);
        assert_eq!(
            messages[1]["tool_calls"][0]["id"],
            messages[2]["tool_call_id"]
        );
    }
}
