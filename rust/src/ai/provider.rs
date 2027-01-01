//! OpenAI Chat Completions 的接口和模型特性。不同供应商只发送实际支持的参数。
use super::AiConfig;
use axum::http::Uri;

// 只匹配官方 Chat Completions 模型名及仍可调用的别名，不猜测带前缀的
// 第三方模型、路由器或本地 DeepSeek 蒸馏模型支持相同的扩展。
// https://api-docs.deepseek.com/zh-cn/quick_start/pricing/
fn deepseek_thinking(model: &str) -> bool {
    matches!(
        model.trim().to_ascii_lowercase().as_str(),
        "deepseek-flash" | "deepseek-v4-pro" | "deepseek-v4-flash" | "deepseek-v4-flash-vision-exp"
    )
}

// https://api-docs.deepseek.com/zh-cn/guides/thinking_mode/
// 旧客户端保存的 medium 等别名可继续读取，但只向上游发送真正支持的档位。
pub(super) fn normalize_effort(model: &str, raw: &str) -> Result<&'static str, &'static str> {
    let raw = raw.trim().to_ascii_lowercase();
    match raw.as_str() {
        "" | "default" => Ok(""),
        "low" => Ok("low"),
        "high" => Ok("high"),
        value if deepseek_thinking(model) => match value {
            "none" | "disabled" => Ok("disabled"),
            "minimal" => Ok("low"),
            "medium" | "xhigh" => Ok("high"),
            "max" | "ultra" => Ok("max"),
            _ => Err("DeepSeek 思考强度支持 low / high / max、关闭或默认"),
        },
        "none" => Ok(""),
        "minimal" => Ok("minimal"),
        "medium" => Ok("medium"),
        _ => Err("当前模型的思考强度支持 minimal / low / medium / high 或默认"),
    }
}

#[derive(Debug, Copy, Clone, Eq, PartialEq, Default, serde::Deserialize, serde::Serialize)]
#[serde(rename_all = "lowercase")]
pub enum ProviderProtocol {
    #[default]
    Openai,
    Anthropic,
}

impl AiConfig {
    pub fn is_anthropic(&self) -> bool {
        self.protocol == ProviderProtocol::Anthropic
    }

    /// 保存与「测试连接」必须走同一套规则。密码框留空只授权沿用原来的完整端点，
    /// 不能把已保存的密钥带去另一个供应商（也包括同一网关下的不同服务）。
    pub(super) fn apply_provider(
        &mut self,
        protocol: Option<ProviderProtocol>,
        base_url: Option<&str>,
        api_key: Option<&str>,
    ) -> Result<(), &'static str> {
        let key = api_key.unwrap_or_default().trim();
        if key.chars().any(char::is_control) {
            return Err("API Key 不能包含控制字符");
        }
        let protocol = protocol.unwrap_or(self.protocol);
        let base = base_url.unwrap_or(&self.base_url).trim().trim_end_matches('/');
        let endpoint = checked_endpoint(base, protocol)?;
        if key.is_empty() && !self.api_key.is_empty()
            && (self.protocol != protocol || checked_endpoint(&self.base_url, self.protocol).ok().as_ref() != Some(&endpoint)) {
            return Err("接口地址或协议已更改，请重新填写 API Key 或先清除原密钥");
        }
        self.base_url = base.to_owned();
        self.protocol = protocol;
        match key {
            "" => {}
            "-" => self.api_key.clear(),
            _ => self.api_key = key.to_owned(),
        }
        Ok(())
    }

    pub(super) fn effective_effort(&self) -> &'static str {
        if self.is_anthropic() { return ""; }
        normalize_effort(&self.model, &self.reasoning_effort).unwrap_or_default()
    }

    /// 测试连接和提取记忆的预算很小，不能让默认 high 耗尽回复额度。
    pub(super) fn use_probe_reasoning(&mut self) {
        self.reasoning_effort = if deepseek_thinking(&self.model) {
            "disabled".into()
        } else {
            String::new()
        };
    }
}

pub fn request_body(cfg: &AiConfig, messages: &[serde_json::Value]) -> serde_json::Value {
    if cfg.is_anthropic() { return super::anthropic::request(cfg, messages, false); }
    let mut body = serde_json::json!({
        "model": cfg.model,
        "messages": messages,
        "max_tokens": cfg.max_tokens,
        "stream": cfg.stream,
    });
    let effort = cfg.effective_effort();
    let deepseek = deepseek_thinking(&cfg.model);
    if deepseek && !effort.is_empty() {
        let mode = if effort == "disabled" { "disabled" } else { "enabled" };
        body["thinking"] = serde_json::json!({ "type": mode });
    }
    if !effort.is_empty() && effort != "disabled" {
        body["reasoning_effort"] = serde_json::json!(effort);
    }
    // DeepSeek 默认开启思考，思考模式不支持 temperature。
    if !deepseek || effort == "disabled" {
        body["temperature"] = serde_json::json!(cfg.temperature);
    }
    body
}

/// Only interactive agent rounds declare tools. Configuration probes and
/// memory extraction remain ordinary chat and can never propose a terminal action.
pub fn agent_request_body(cfg: &AiConfig, messages: &[serde_json::Value]) -> serde_json::Value {
    if cfg.read_only {
        return request_body(cfg, messages);
    }
    if cfg.is_anthropic() {
        return super::anthropic::request(cfg, messages, true);
    }
    let mut body = request_body(cfg, messages);
    body["tools"] = serde_json::json!([{"type":"function","function":{
        "name":"execute_command",
        "description":"提交当前终端的一条命令，等待用户确认和实际结果。每步至多调用一次。",
        "parameters":{"type":"object","properties":{
            "command":{"type":"string","description":"单条可见的非交互式 shell 命令，等待用户确认；不含换行、制表符、提示符或代码围栏。不要把多步脚本压成一行绕过确认"},
            "purpose":{"type":"string","description":"向用户说明此命令的实际用途"}
        },"required":["command"],"additionalProperties":false}
    }}]);
    if let Some(prompt) = body.pointer_mut("/messages/0/content") {
        if let Some(text) = prompt.as_str() {
            *prompt = serde_json::Value::String(format!("{text}\n\n当前接口已提供原生 execute_command 函数。需要操作时优先使用该函数，一步仅提议一条；不要把工具标记、DSML 或调用参数作为正文打印。收到真实工具结果后再描述执行情况。"));
        }
    }
    body
}

/// 把 base_url 拼成 chat/completions 的完整地址。
///
/// 用户可能填 `https://api.deepseek.com`、`.../v1`、甚至直接填完整端点，
/// 三种都接受。
pub fn completions_url(base: &str) -> String {
    let b = base.trim_end_matches('/');
    if b.ends_with("/chat/completions") {
        b.to_string()
    } else {
        format!("{}/chat/completions", b)
    }
}

pub(super) fn checked_endpoint(base: &str, protocol: ProviderProtocol) -> Result<Uri, &'static str> {
    if !(base.starts_with("http://") || base.starts_with("https://")) {
        return Err("接口地址必须以 http:// 或 https:// 开头");
    }
    let endpoint = match protocol {
        ProviderProtocol::Openai => completions_url(base),
        ProviderProtocol::Anthropic => super::anthropic::url(base),
    };
    let uri = endpoint.parse::<Uri>().map_err(|_| "接口地址格式不正确")?;
    if base.contains(['?', '#', '\\'])
        || uri.host().unwrap_or_default().is_empty()
        || uri.authority().is_some_and(|a| a.as_str().contains('@'))
    {
        return Err("请填写不含登录信息、查询参数和片段的模型接口地址");
    }
    Ok(uri)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ai::AiStore;
    use serde_json::json;

    #[test]
    fn deepseek_sends_only_chat_completion_efforts() {
        let store = AiStore::load(None);
        assert_eq!(store.get().model, "deepseek-flash");
        let default = request_body(&store.get(), &[]);
        for field in ["thinking", "reasoning_effort", "temperature"] {
            assert!(default.get(field).is_none());
        }
        for (legacy, expected) in [
            ("low", "low"), ("high", "high"), (" MAX ", "max"),
            ("minimal", "low"), ("medium", "high"), ("xhigh", "high"), ("ultra", "max"),
        ] {
            let cfg = store.update(&json!({"reasoningEffort": legacy})).unwrap();
            assert_eq!(cfg.public_view()["reasoningEffort"], expected);
            let body = request_body(&cfg, &[]);
            assert_eq!(body["thinking"], json!({"type":"enabled"}));
            assert_eq!(body["reasoning_effort"], expected);
            assert!(body.get("temperature").is_none());
        }
        assert!(store.update(&json!({"reasoningEffort":"unknown"})).is_err());
        assert!(store.update(&json!({"reasoningEffort":42})).is_err());
        assert_eq!(store.get().reasoning_effort, "max");
    }

    #[test]
    fn deepseek_disable_and_short_probes_use_the_switch_not_an_effort() {
        for model in ["deepseek-flash", "deepseek-v4-pro", "deepseek-v4-flash", "deepseek-v4-flash-vision-exp"] {
            let mut cfg = AiConfig { model: model.into(), ..AiConfig::default() };
            for value in ["none", "disabled", "probe"] {
                cfg.reasoning_effort = value.into();
                if value == "probe" {
                    cfg.use_probe_reasoning();
                }
                let body = request_body(&cfg, &[]);
                assert_eq!(body["thinking"], json!({"type":"disabled"}));
                assert!(body.get("reasoning_effort").is_none());
                assert!(body.get("temperature").is_some());
            }
        }
    }

    #[test]
    fn changing_models_cannot_leak_deepseek_parameters() {
        let store = AiStore::load(None);
        store.update(&json!({"reasoning_effort":"max"})).unwrap();
        let mut generic = store.update(&json!({"model":"local/deepseek-flash"})).unwrap();
        assert_eq!(generic.reasoning_effort, "");
        assert!(store.update(&json!({"reasoningEffort":"max"})).is_err());
        generic.reasoning_effort = "max".into(); // 来自旧配置文件，而非已经校验过的表单
        assert!(request_body(&generic, &[]).get("reasoning_effort").is_none());
        for level in ["minimal", "low", "medium", "high"] {
            let mut cfg = store.update(&json!({"reasoningEffort":level})).unwrap();
            let body = request_body(&cfg, &[]);
            assert_eq!(body["reasoning_effort"], level);
            assert!(body.get("thinking").is_none());
            assert!(body.get("temperature").is_some());
            cfg.use_probe_reasoning();
            assert!(request_body(&cfg, &[]).get("reasoning_effort").is_none());
        }
        store.update(&json!({"reasoningEffort":"medium"})).unwrap();
        let cfg = store.update(&json!({"model":"deepseek-v4-pro"})).unwrap();
        assert_eq!(cfg.reasoning_effort, "high");
    }

    #[test]
    fn a_saved_key_stays_bound_to_its_endpoint_on_save_and_probe() {
        let store = AiStore::load(None);
        store.update(&json!({"baseUrl":"https://example.org/v1", "apiKey":"fixture"})).unwrap();
        store.update(&json!({"baseUrl":"https://EXAMPLE.org/v1/chat/completions/"})).unwrap();
        for target in ["http://example.org/v1", "https://other.example/v1", "https://example.org/v2"] {
            let mut probe = store.get();
            assert!(probe.apply_provider(None, Some(target), Some("")).is_err());
            assert!(store.update(&json!({"baseUrl":target})).is_err());
        }
        assert_eq!(store.get().api_key, "fixture");
        assert!(store.update(&json!({"apiKey":"a\nb"})).is_err());
        assert!(store.update(&json!({"baseUrl":"https://user@example.org/v1","apiKey":"new"})).is_err());
        assert!(store.update(&json!({"baseUrl":"https://example.org/v2","apiKey":"new"})).is_ok());
        assert_eq!(store.get().api_key, "new");
        assert!(store.update(&json!({"baseUrl":"https://other.example/v1","apiKey":"-"})).unwrap().api_key.is_empty());
    }
}
