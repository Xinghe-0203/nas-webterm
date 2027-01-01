//! AI 聊天记录（会话历史）的持久化。
//!
//! 以前对话历史只活在浏览器内存里（`web/src/ai/agent.ts` 的 `turns` 数组）：
//! 刷新页面、换个浏览器、关掉标签页就没了；服务端只存了「长期记忆」
//! （机器配置、用户偏好这类事实），那不是聊天记录。
//!
//! 这里把每一轮对话落盘到 `${TRIM_PKGVAR}/ai-history.json`（和 `ai.json`、
//! `ai-memory.md` 放在一起），于是：
//!
//! * 刷新页面后对话还在，模型也能接着上次的上下文继续聊；
//! * 换一台设备打开同一个应用，看到的是同一份记录；
//! * 可以在「聊天记录」里翻出以前的对话、继续聊或者删掉。
//!
//! 写盘规则与长期记忆一致：先写 `.tmp` 再 rename（原子替换），权限 0600。

use std::io::{BufWriter, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};

use axum::body::Bytes;
use serde::{Deserialize, Serialize};

use super::ChatMessage;

/// 最多保留多少个会话（超了从最旧的开始丢）。
const MAX_CONVERSATIONS: usize = 50;
/// 单个会话最多保留多少轮（一问一答算一轮）。
const MAX_TURNS: usize = 200;
/// 历史文件最大字节数，超了继续丢最旧的会话。
const MAX_FILE_BYTES: usize = 4 * 1024 * 1024;
/// 标题最多多少字符。
const MAX_TITLE_CHARS: usize = 28;
/// 预览最多多少字符。
const MAX_PREVIEW_CHARS: usize = 60;

/// 一轮对话里执行过的一条命令。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HistoryCommand {
    pub command: String,
    #[serde(default)]
    pub purpose: String,
    #[serde(default)]
    pub output: String,
    #[serde(default)]
    pub exit_code: Option<i32>,
    #[serde(default)]
    pub timed_out: bool,
    #[serde(default)]
    pub danger: bool,
    #[serde(default)]
    pub auto: bool,
}

/// 一轮对话在界面上的回放块。
///
/// 顺序和用户当时看到的完全一致：文字、命令卡片、文字、命令卡片……
/// 这样从历史里打开一个会话时，界面和当时一模一样。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum HistoryBlock {
    /// 模型输出的一段文字。
    Text { text: String },
    /// 模型的思考过程（DeepSeek / Kimi 等返回 reasoning_content 的模型）。
    Thinking {
        /// Original model round; older files do not contain it.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        step: Option<usize>,
        #[serde(default)]
        text: String,
        /// 思考耗时（秒），0 表示未知；只用于回显标题，不影响模型上下文。
        #[serde(default)]
        seconds: u64,
    },
    /// 一次命令执行。
    Command { command: HistoryCommand },
}

/// 一轮对话：用户问了一句，AI 答了一段，中间跑了哪些命令。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HistoryTurn {
    /// 用户的原始输入。
    pub user: String,
    /// 助手这一轮的完整回复原文（含协议标签，用于模型上下文）。
    #[serde(default)]
    pub assistant: String,
    /// 界面回放用的块。
    #[serde(default)]
    pub blocks: Vec<HistoryBlock>,
    /// 发生时间（unix 毫秒）。
    #[serde(default)]
    pub at: u64,
}

/// 一个会话。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Conversation {
    pub id: String,
    pub title: String,
    /// 创建时间（unix 毫秒）。
    #[serde(default)]
    pub created_at: u64,
    /// 最后更新时间（unix 毫秒）。
    #[serde(default)]
    pub updated_at: u64,
    #[serde(default)]
    pub turns: Vec<HistoryTurn>,
}

/// 会话列表里的一项（不含正文，列表页用）。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConversationSummary {
    pub id: String,
    pub title: String,
    /// 创建时间（unix 毫秒）。
    pub created_at: u64,
    /// 最后更新时间（unix 毫秒）。
    pub updated_at: u64,
    /// 轮数。
    pub turns: usize,
    /// 最后一句摘要。
    pub preview: String,
}

const DETAIL_PREFIX: &[u8] = br#"{"ok":true,"data":"#;
const ENVELOPE_BYTES: usize = DETAIL_PREFIX.len() + 1; // closing brace

fn encode_detail(record: &Conversation) -> std::io::Result<Bytes> {
    // One immutable allocation serves the HTTP response and the record on disk. Only
    // serde writes user-supplied fields; neither concatenation nor escaping is repeated on GET.
    let mut frame = Vec::with_capacity(128);
    frame.extend_from_slice(DETAIL_PREFIX);
    serde_json::to_writer(&mut frame, record)?;
    frame.push(b'}');
    Ok(Bytes::from(frame))
}

/// 同一份记录只编码一次。未改动的会话在写盘时直接复用原有字节，
/// 整个缓存和磁盘使用相同的字节/条数上限，避免重启后列表突然变短。
struct CachedConversation {
    record: Conversation,
    detail: Bytes,
    preview: String,
}

impl std::ops::Deref for CachedConversation {
    type Target = Conversation;

    fn deref(&self) -> &Conversation {
        &self.record
    }
}

impl CachedConversation {
    fn disk_record(&self) -> &[u8] {
        &self.detail[DETAIL_PREFIX.len()..self.detail.len() - 1]
    }

    fn encode(mut record: Conversation) -> std::io::Result<Arc<Self>> {
        let excess = record.turns.len().saturating_sub(MAX_TURNS);
        record.turns.drain(..excess);
        let mut detail = encode_detail(&record)?;
        // 原本“至少保留一条会话”的逻辑使超大单个会话完全绕过文件上限。
        // 只在超限时计算要裁掉的旧轮次，每个被裁掉的轮次最多再编码一次。
        if detail.len() - ENVELOPE_BYTES + 2 > MAX_FILE_BYTES {
            let mut remaining = detail.len() - ENVELOPE_BYTES + 2;
            let mut drop_turns = 0;
            for turn in record.turns.iter().take(record.turns.len().saturating_sub(1)) {
                remaining -= serde_json::to_vec(turn)?.len() + 1;
                drop_turns += 1;
                if remaining <= MAX_FILE_BYTES {
                    break;
                }
            }
            record.turns.drain(..drop_turns);
            if remaining > MAX_FILE_BYTES {
                // 最新的单轮也放不下时，保留有明确标记的纯文本摘录。
                // 不截断命令卡片，避免把不完整的命令当成实际执行内容。
                if let Some(turn) = record.turns.last_mut() {
                    turn.user = turn.user.chars().take(2048).collect();
                    turn.assistant = format!(
                        "（本轮过长，历史仅保留文字摘录，不含完整命令或思考详情。）\n{}",
                        turn.assistant.chars().take(16384).collect::<String>()
                    );
                    turn.blocks = vec![HistoryBlock::Text { text: turn.assistant.clone() }];
                }
            }
            detail = encode_detail(&record)?;
            if detail.len() - ENVELOPE_BYTES + 2 > MAX_FILE_BYTES {
                return Err(std::io::Error::new(std::io::ErrorKind::InvalidData, "聊天记录元数据超限"));
            }
        }
        let preview = preview_of(&record);
        Ok(Arc::new(Self { record, detail, preview }))
    }
}

fn trim_cache(records: &mut Vec<Arc<CachedConversation>>) {
    let mut size = 2; // []
    let mut retained = 0;
    for item in records.iter().rev().take(MAX_CONVERSATIONS) {
        size += item.disk_record().len() + usize::from(retained > 0);
        if size > MAX_FILE_BYTES {
            break;
        }
        retained += 1;
    }
    records.drain(..records.len() - retained);
}

/// 聊天记录存储。
pub struct ChatHistory {
    /// 空路径 = 只在内存里保存（没配 --ai-config 的开发模式）。
    path: PathBuf,
    cache: Mutex<Vec<Arc<CachedConversation>>>,
    /// 仅串行化修改；读取、新任务的代际校验均不等磁盘。
    writer: Mutex<()>,
    generation: AtomicU64,
}

impl ChatHistory {
    /// 载入历史文件。文件损坏时只告警、不让整个 AI 起不来。
    pub fn load(path: Option<PathBuf>) -> Self {
        let path = path.unwrap_or_default();
        let mut conversations = Vec::new();
        if !path.as_os_str().is_empty() {
            match std::fs::read_to_string(&path) {
                Ok(raw) => match serde_json::from_str::<Vec<Conversation>>(&raw) {
                    Ok(list) => conversations = list,
                    Err(e) => crate::log_warn!("AI 聊天记录解析失败，已忽略旧记录: {}", e),
                },
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
                Err(e) => crate::log_warn!("AI 聊天记录读取失败: {}", e),
            }
        }
        // 1.2.5 之前的服务端没有过滤协议标签，历史里可能留着
        // `<execute` 这种半截标签碎片（界面上的 ToolFilter 挡住了，
        // 但存盘的是原文）。载入时清一遍，脏数据不会一直留着。
        //
        // 注意：要清理两种形态——
        //   * 整段回复（assistant / 文本块）里的标签；
        //   * 模型上下文里那条「已执行命令」说明也是自己拼的，不含标签。
        // 只要清洗结果变了就记一次，用来决定是否写回磁盘。
        let mut cleaned = 0usize;
        for c in conversations.iter_mut() {
            for t in c.turns.iter_mut() {
                let mut changed = clean_legacy_text(&mut t.assistant);
                for block in &mut t.blocks {
                    if let HistoryBlock::Text { text } | HistoryBlock::Thinking { text, .. } = block {
                        changed |= clean_legacy_text(text);
                    }
                }
                if changed {
                    cleaned += 1;
                }
            }
        }
        let mut records = conversations.into_iter().filter_map(|record| {
            match CachedConversation::encode(record) {
                Ok(cached) => Some(cached),
                Err(e) => {
                    crate::log_warn!("聊天记录无法载入: {}", e);
                    None
                }
            }
        }).collect();
        trim_cache(&mut records);
        let store = Self {
            path,
            cache: Mutex::new(records),
            writer: Mutex::new(()),
            generation: AtomicU64::new(0),
        };
        if cleaned > 0 {
            crate::log_info!("已清理 {} 条聊天记录里的协议标签碎片", cleaned);
            // 顺手写回磁盘：否则每次启动都要重新清理一遍，
            // 而且旧文件里的脏数据会一直留着（导出 / 手工查看时会看到）。
            let guard = store.cache.lock().unwrap_or_else(|e| e.into_inner());
            store.save(&guard);
        }
        store
    }

    /// 会话列表，按最近更新排序。
    ///
    /// 内部用 `Vec` 的顺序表示更新时间顺序（越靠后越新），所以即使两条
    /// 会话在同一毫秒内被更新过，先后顺序也不会乱。
    pub fn list(&self) -> Vec<ConversationSummary> {
        let snapshot = self.cache.lock().unwrap_or_else(|e| e.into_inner()).clone();
        snapshot
            .iter()
            .rev()
            .map(|c| ConversationSummary {
                id: c.id.clone(),
                title: c.title.clone(),
                created_at: c.created_at,
                updated_at: c.updated_at,
                turns: c.turns.len(),
                preview: c.preview.clone(),
            })
            .collect()
    }

    /// 续聊校验不复制整份历史（包括思考、命令和输出）。
    pub fn contains(&self, id: &str) -> bool {
        self.cache.lock().unwrap_or_else(|e| e.into_inner()).iter().any(|c| c.id == id)
    }

    /// Reopening history only clones a reference-counted buffer; slow HTTP readers cannot
    /// hold the cache lock or observe a partially updated/deleted conversation.
    pub(super) fn detail_json(&self, id: &str) -> Option<Bytes> {
        self.cache.lock().unwrap_or_else(|e| e.into_inner())
            .iter().find(|c| c.id == id).map(|c| c.detail.clone())
    }

    #[cfg(test)]
    pub(super) fn get(&self, id: &str) -> Option<Conversation> {
        let entry = self.cache.lock().unwrap_or_else(|e| e.into_inner())
            .iter().find(|c| c.id == id).cloned()?;
        Some(entry.record.clone())
    }

    /// A successful DELETE means a reload cannot resurrect the record. Serialize
    /// writers, save the replacement first, then publish it to cache readers.
    pub fn delete(&self, id: &str) -> std::io::Result<bool> {
        let _writer = self.writer.lock().unwrap_or_else(|e| e.into_inner());
        let mut snapshot = self.cache.lock().unwrap_or_else(|e| e.into_inner()).clone();
        let Some(i) = snapshot.iter().position(|c| c.id == id) else { return Ok(false); };
        snapshot.remove(i);
        self.persist(&snapshot)?;
        *self.cache.lock().unwrap_or_else(|e| e.into_inner()) = snapshot;
        Ok(true)
    }

    pub fn clear(&self) -> std::io::Result<()> {
        let _writer = self.writer.lock().unwrap_or_else(|e| e.into_inner());
        self.persist(&[])?;
        let mut cache = self.cache.lock().unwrap_or_else(|e| e.into_inner());
        cache.clear();
        self.generation.fetch_add(1, Ordering::AcqRel);
        Ok(())
    }

    /// 清空聊天记录时改变代际，使清空之前的在途请求不再被保存。
    pub fn generation(&self) -> u64 {
        self.generation.load(Ordering::Acquire)
    }

    #[cfg(test)]
    pub fn append_turn(&self, id: &str, turn: HistoryTurn) {
        self.finish_turn(id, turn, self.generation(), false);
    }

    pub fn finish_turn(&self, id: &str, turn: HistoryTurn, generation: u64, existing: bool) {
        let _writer = self.writer.lock().unwrap_or_else(|e| e.into_inner());
        if self.generation() != generation {
            return;
        }
        // 快照只复制 Arc；更新、编码和 I/O 都不持有读者使用的缓存锁。
        let mut snapshot = self.cache.lock().unwrap_or_else(|e| e.into_inner()).clone();
        let now = now_millis();
        let mut record = match snapshot.iter().position(|c| c.id == id) {
            Some(i) => snapshot.remove(i).record.clone(),
            None if existing => return, // 续聊已被删除，不能复活。
            None => Conversation {
                id: id.to_owned(),
                title: String::new(),
                created_at: now,
                updated_at: now,
                turns: Vec::new(),
            },
        };
        if record.title.is_empty() {
            record.title = title_of(&turn.user);
        }
        record.updated_at = now;
        record.turns.push(turn);
        match CachedConversation::encode(record) {
            Ok(cached) => snapshot.push(cached),
            Err(e) => {
                crate::log_warn!("更新聊天记录失败: {}", e);
                return;
            }
        }
        trim_cache(&mut snapshot);
        *self.cache.lock().unwrap_or_else(|e| e.into_inner()) = snapshot.clone();
        self.save(&snapshot);
    }

    /// 取某个会话的历史，转成模型能直接用的消息列表。
    ///
    /// `max_turns` 是「保留多少轮」，与服务端设置里的「对话历史轮数」一致。
    pub fn model_context(&self, id: &str, max_turns: usize) -> Vec<ChatMessage> {
        let entry = self.cache.lock().unwrap_or_else(|e| e.into_inner())
            .iter().find(|c| c.id == id).cloned();
        let Some(c) = entry else {
            return Vec::new();
        };
        let start = c.turns.len().saturating_sub(max_turns);
        let mut out = Vec::new();
        for t in &c.turns[start..] {
            if !t.user.trim().is_empty() {
                out.push(ChatMessage {
                    role: "user".to_string(),
                    content: t.user.clone(),
                });
            }
            if !t.assistant.trim().is_empty() {
                out.push(ChatMessage {
                    role: "assistant".to_string(),
                    content: t.assistant.clone(),
                });
            }
        }
        out
    }

    /// 调用方持有写锁。分段写入，不再将所有记录拼成额外的大字符串。
    fn save(&self, conversations: &[Arc<CachedConversation>]) {
        if let Err(e) = self.persist(conversations) {
            crate::log_warn!("保存聊天记录失败: {}", e);
        }
    }

    fn persist(&self, conversations: &[Arc<CachedConversation>]) -> std::io::Result<()> {
        if self.path.as_os_str().is_empty() { return Ok(()); }
        if let Some(dir) = self.path.parent().filter(|d| !d.as_os_str().is_empty()) {
            std::fs::create_dir_all(dir)?;
        }
        let tmp = self.path.with_file_name(format!("{}.tmp", new_id(".ai-history")?));
        let mut options = std::fs::OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let mut out = BufWriter::new(options.open(&tmp)?);
        let result = (|| {
            out.write_all(b"[")?;
            for (index, conversation) in conversations.iter().enumerate() {
                if index > 0 {
                    out.write_all(b",")?;
                }
                out.write_all(conversation.disk_record())?;
            }
            out.write_all(b"]")?;
            out.flush()?;
            drop(out);
            std::fs::rename(&tmp, &self.path)
        })();
        if result.is_err() {
            let _ = std::fs::remove_file(&tmp);
        }
        result
    }
}

/// 聊天记录文件路径（跟 ai.json 同目录）。
pub fn history_path_for(config_path: &Path) -> PathBuf {
    config_path.with_file_name("ai-history.json")
}

/// 不允许熵源故障时用全零 id 复用聊天记录或任务审批。
pub(super) fn new_id(prefix: &str) -> std::io::Result<String> {
    use std::io::Read;
    let mut buf = [0u8; 12];
    std::fs::File::open("/dev/urandom")?.read_exact(&mut buf)?;
    let hex: String = buf.iter().map(|b| format!("{:02x}", b)).collect();
    Ok(format!("{prefix}-{hex}"))
}

/// 当前时间（unix 毫秒）。
///
/// 用毫秒而不是秒：同一秒内连续问两句话时，列表排序必须能区分先后，
/// 否则「最近更新」会随机跳。
pub fn now_millis() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// 用第一句用户输入当会话标题。
fn title_of(user: &str) -> String {
    let first = user.lines().next().unwrap_or("").trim();
    let mut chars: Vec<char> = first.chars().collect();
    if chars.len() > MAX_TITLE_CHARS {
        chars.truncate(MAX_TITLE_CHARS);
        chars.push('…');
    }
    let title: String = chars.into_iter().collect();
    if title.is_empty() {
        "（空对话）".to_string()
    } else {
        title
    }
}

// Old releases sometimes persisted protocol markers. Plain markdown/text must not be
// reallocated during every startup merely to find that there are no markers.
fn clean_legacy_text(text: &mut String) -> bool {
    if !text.contains('<') { return false; }
    let clean = crate::ai::protocol::strip_protocol_tags(text);
    if clean == *text { return false; }
    *text = clean;
    true
}

/// 列表里的摘要：优先用助手最后一段话。
fn preview_of(c: &Conversation) -> String {
    let Some(turn) = c.turns.last() else { return String::new(); };
    let raw = if turn.assistant.trim().is_empty() { &turn.user } else { &turn.assistant };
    let cleaned;
    let text = if raw.contains('<') {
        cleaned = crate::ai::protocol::strip_protocol_tags(raw);
        cleaned.as_str()
    } else {
        raw.as_str()
    };
    let mut chars = text.lines().next().unwrap_or("").trim().chars();
    let mut preview: String = chars.by_ref().take(MAX_PREVIEW_CHARS).collect();
    if chars.next().is_some() { preview.push('…'); }
    preview
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tmp_path(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("ai-hist-{}-{}", tag, std::process::id()));
        let _ = std::fs::create_dir_all(&dir);
        dir.join("ai-history.json")
    }

    fn turn(user: &str, assistant: &str) -> HistoryTurn {
        HistoryTurn {
            user: user.to_string(),
            assistant: assistant.to_string(),
            blocks: vec![HistoryBlock::Text {
                text: assistant.to_string(),
            }],
            at: now_millis(),
        }
    }

    #[test]
    fn append_and_read_back() {
        let path = tmp_path("append");
        let _ = std::fs::remove_file(&path);
        let store = ChatHistory::load(Some(path.clone()));
        store.append_turn("conv-a", turn("帮我看看磁盘", "根分区还有 58%"));
        store.append_turn("conv-a", turn("那内存呢", "内存 7.4Gi"));
        store.append_turn("conv-b", turn("换个话题", "好的"));

        let list = store.list();
        assert_eq!(list.len(), 2);
        // 最近的会话排前面
        assert_eq!(list[0].id, "conv-b");

        let one = store.get("conv-a").expect("会话应存在");
        assert_eq!(one.turns.len(), 2);
        assert_eq!(one.title, "帮我看看磁盘");

        // 落盘后重新载入，内容还在
        let again = ChatHistory::load(Some(path.clone()));
        let one = again.get("conv-a").expect("重新载入后仍在");
        assert_eq!(one.turns.len(), 2);
        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn repeated_detail_uses_same_bytes_and_persists_only_the_record() {
        let path = tmp_path("detail-json");
        let store = ChatHistory::load(Some(path.clone()));
        let message = "引号 \"、换行\n、斜线 \\ 和 } JSON";
        store.append_turn("id", turn("问题", message));
        let first = store.detail_json("id").unwrap();
        let other_reader = store.detail_json("id").unwrap();
        assert_eq!(first.as_ptr(), other_reader.as_ptr());
        let data: serde_json::Value = serde_json::from_slice(&first).unwrap();
        assert_eq!(data["ok"], true);
        assert_eq!(data["data"]["turns"][0]["assistant"], message);
        let disk: serde_json::Value = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
        assert_eq!(disk[0], data["data"]);
        store.append_turn("id", turn("two", "two"));
        assert_ne!(store.detail_json("id").unwrap().as_ptr(), first.as_ptr());
        store.delete("id").unwrap();
        assert!(store.detail_json("id").is_none());
        assert_eq!(other_reader, first); // Existing readers keep their consistent snapshot.
        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn model_context_is_turn_limited() {
        let path = tmp_path("ctx");
        let _ = std::fs::remove_file(&path);
        let store = ChatHistory::load(Some(path.clone()));
        store.append_turn("c", turn("问题1", "回答1"));
        store.append_turn("c", turn("问题2", "回答2"));
        store.append_turn("c", turn("问题3", "回答3"));

        let ctx = store.model_context("c", 2);
        // 只保留最近 2 轮 = 4 条消息
        assert_eq!(ctx.len(), 4);
        assert_eq!(ctx[0].content, "问题2");
        assert_eq!(ctx[1].content, "回答2");
        assert_eq!(ctx[3].content, "回答3");

        // 不存在的会话没有上下文
        assert!(store.model_context("nope", 4).is_empty());
        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn concurrent_writes_persist_in_cache_order() {
        let path = tmp_path("ordered");
        let store = ChatHistory::load(Some(path.clone()));
        std::thread::scope(|scope| {
            for id in ["left", "right"] {
                let store = &store;
                scope.spawn(move || store.append_turn(id, turn(id, "saved")));
            }
        });
        let ids = |history: &ChatHistory| history.list().into_iter().map(|c| c.id).collect::<Vec<_>>();
        assert_eq!(ids(&store).len(), 2);
        assert_eq!(ids(&store), ids(&ChatHistory::load(Some(path))));
    }

    #[test]
    fn late_turn_cannot_undo_delete_or_clear() {
        let path = tmp_path("late-turn");
        let store = ChatHistory::load(Some(path.clone()));
        let generation = store.generation();
        store.append_turn("a", turn("first", "saved"));
        assert!(store.delete("a").unwrap());
        store.finish_turn("a", turn("late", "ignored"), generation, true);
        store.clear().unwrap();
        store.finish_turn("new", turn("pending", "ignored"), generation, false);
        assert!(store.list().is_empty());
        assert!(ChatHistory::load(Some(path)).list().is_empty());
    }

    #[test]
    fn failed_clear_does_not_invalidate_a_pending_turn() {
        let path = tmp_path("clear-failure");
        let store = ChatHistory::load(Some(path.clone()));
        store.append_turn("kept", turn("first", "answer"));
        let generation = store.generation();
        let backup = path.with_extension("saved");
        std::fs::rename(&path, &backup).unwrap();
        std::fs::create_dir(&path).unwrap(); // deterministic rename failure, even as root
        assert!(store.clear().is_err());
        assert_eq!(store.generation(), generation);
        assert!(store.contains("kept"));
        std::fs::remove_dir(&path).unwrap();
        std::fs::rename(&backup, &path).unwrap();
        store.finish_turn("kept", turn("pending", "later answer"), generation, true);
        assert_eq!(ChatHistory::load(Some(path)).list()[0].preview, "later answer");
    }

    #[test]
    fn delete_and_clear() {
        let path = tmp_path("del");
        let _ = std::fs::remove_file(&path);
        let store = ChatHistory::load(Some(path.clone()));
        store.append_turn("c1", turn("a", "b"));
        store.append_turn("c2", turn("c", "d"));
        assert!(store.delete("c1").unwrap());
        assert!(!store.delete("c1").unwrap());
        assert_eq!(store.list().len(), 1);
        store.clear().unwrap();
        assert!(store.list().is_empty());
        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn preview_skips_protocol_tags() {
        let c = Conversation {
            id: "x".to_string(),
            title: "t".to_string(),
            created_at: 0,
            updated_at: 0,
            turns: vec![turn(
                "问题",
                "先看磁盘<execute_command><command>df -h</command></execute_command>",
            )],
        };
        let p = preview_of(&c);
        assert!(!p.contains("execute_command"));
        assert!(p.contains("先看磁盘"));
    }

    #[test]
    fn load_cleans_protocol_tag_fragments() {
        let path = tmp_path("clean");
        let _ = std::fs::remove_file(&path);
        // 模拟旧版本写下的脏数据：助手文本里有半截标签
        let mut t = turn("问题", "<execute\n> 已执行命令：df -h\n结果");
        t.blocks = vec![HistoryBlock::Text {
            text: "<execute".to_string(),
        }];
        let raw = serde_json::to_string_pretty(&vec![Conversation {
            id: "c1".to_string(),
            title: "t".to_string(),
            created_at: 0,
            updated_at: 0,
            turns: vec![t],
        }])
        .unwrap();
        std::fs::write(&path, raw).unwrap();

        let store = ChatHistory::load(Some(path.clone()));
        let one = store.get("c1").expect("会话应存在");
        assert!(!one.turns[0].assistant.contains("<execute"));
        assert!(one.turns[0].assistant.contains("已执行命令"));
        if let HistoryBlock::Text { text } = &one.turns[0].blocks[0] {
            assert!(!text.contains("<execute"));
        }
        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn disk_and_cache_share_the_byte_cap_even_for_one_conversation() {
        let path = tmp_path("cap");
        let store = ChatHistory::load(Some(path.clone()));
        // 一轮正文在模型上下文和回放中各出现一次，两个这样的轮次放不下。
        let text = "a".repeat(MAX_FILE_BYTES / 4);
        store.append_turn("old", turn("old", &text));
        store.append_turn("new", turn("first", &text));
        assert!(!store.contains("old"));
        store.append_turn("new", turn("latest", &text));
        let record = store.get("new").unwrap();
        assert_eq!(record.turns.len(), 1);
        assert_eq!(record.turns[0].user, "latest");
        assert_eq!(record.turns[0].assistant, text);
        let metadata = std::fs::metadata(&path).unwrap();
        assert!(metadata.len() <= MAX_FILE_BYTES as u64);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(metadata.permissions().mode() & 0o777, 0o600);
        }
        let restored = ChatHistory::load(Some(path));
        assert!(!restored.contains("old"));
        assert_eq!(restored.get("new").unwrap().turns.len(), 1);
    }

    #[test]
    fn oversized_single_turn_becomes_a_marked_utf8_excerpt() {
        let path = tmp_path("excerpt");
        let store = ChatHistory::load(Some(path.clone()));
        store.append_turn("huge", turn("问题", &"界".repeat(MAX_FILE_BYTES / 6 + 1)));
        assert!(std::fs::metadata(&path).unwrap().len() <= MAX_FILE_BYTES as u64);
        let turn = store.get("huge").unwrap().turns.pop().unwrap();
        assert!(turn.assistant.contains("摘录"));
        assert!(turn.assistant.ends_with('界'));
        let restored = ChatHistory::load(Some(path));
        assert_eq!(restored.get("huge").unwrap().turns[0].assistant, turn.assistant);
    }

    #[test]
    fn broken_file_does_not_break_startup() {
        let path = tmp_path("broken");
        std::fs::write(&path, b"{ not json").unwrap();
        let store = ChatHistory::load(Some(path.clone()));
        assert!(store.list().is_empty());
        let _ = std::fs::remove_file(&path);
    }
}
