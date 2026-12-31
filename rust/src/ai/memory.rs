//! Durable, bounded long-term memory shared by all Agent sessions in this instance.

use std::fs::{self, OpenOptions};
use std::io::{self, Write};
use std::os::unix::fs::OpenOptionsExt;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

pub(super) struct MemoryStore {
    path: Option<PathBuf>,
    // A settings edit invalidates model writes already in flight. Automatic appends
    // use the same lock for the complete read/modify/rename, not just the rename.
    generation: Mutex<u64>,
}

pub(super) struct MemoryTicket {
    store: Arc<MemoryStore>,
    generation: u64,
}

impl MemoryStore {
    pub(super) fn new(config: Option<&Path>) -> Self {
        Self {
            path: config.map(|p| p.with_file_name("ai-memory.md")),
            generation: Mutex::new(0),
        }
    }

    // Settings must edit the original text, not a truncated model-context preview.
    pub(super) fn read(&self) -> io::Result<String> {
        let Some(path) = &self.path else {
            return Ok(String::new());
        };
        let raw = match fs::read_to_string(path) {
            Ok(raw) => raw,
            Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(String::new()),
            Err(e) => return Err(e),
        };
        Ok(raw)
    }

    pub(super) fn snapshot(
        self: &Arc<Self>,
        limit: usize,
    ) -> (Option<MemoryTicket>, Option<String>) {
        let epoch = self.generation.lock().unwrap_or_else(|e| e.into_inner());
        if self.path.is_none() {
            return (None, None);
        }
        let text = match self.read() {
            Ok(raw) => {
                let text = raw.trim();
                let tail = text
                    .char_indices()
                    .rev()
                    .nth(limit)
                    .map_or(0, |(i, c)| i + c.len_utf8());
                Some(text[tail..].to_owned()).filter(|s| !s.is_empty())
            }
            Err(e) => {
                crate::log_warn!("读取长期记忆失败，当前任务不更新记忆: {}", e);
                return (None, None);
            }
        };
        (
            Some(MemoryTicket {
                store: self.clone(),
                generation: *epoch,
            }),
            text,
        )
    }

    pub(super) fn invalidate(&self) {
        let mut epoch = self.generation.lock().unwrap_or_else(|e| e.into_inner());
        *epoch = epoch.wrapping_add(1);
    }

    pub(super) fn replace(&self, text: &str, limit: usize) -> Result<(), String> {
        let path = self
            .path
            .as_ref()
            .ok_or("未配置 AI 配置文件路径，无法保存记忆")?;
        let text = text.trim();
        if text.chars().count() > limit {
            return Err(format!("长期记忆超过 {limit} 字符，未修改原记录"));
        }
        let mut epoch = self.generation.lock().unwrap_or_else(|e| e.into_inner());
        let result = if text.is_empty() {
            match fs::remove_file(path) {
                Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(()),
                result => result,
            }
        } else {
            write_atomic(path, text)
        };
        result.map_err(|e| format!("保存记忆失败: {e}"))?;
        *epoch = epoch.wrapping_add(1);
        Ok(())
    }
}

impl MemoryTicket {
    pub(super) fn is_current(&self) -> bool {
        *self
            .store
            .generation
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            == self.generation
    }

    /// False = no write (stale run, duplicate or overlong fact), not an I/O error.
    pub(super) fn append(&self, facts: &[String], limit: usize) -> io::Result<bool> {
        let epoch = self
            .store
            .generation
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if *epoch != self.generation {
            return Ok(false);
        }
        let Some(path) = &self.store.path else {
            return Ok(false);
        };
        let raw = match fs::read_to_string(path) {
            Ok(raw) => raw,
            Err(e) if e.kind() == io::ErrorKind::NotFound => String::new(),
            Err(e) => return Err(e),
        };
        let mut lines: Vec<String> = raw
            .lines()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
            .collect();
        let old_len = lines.len();
        let mut known: std::collections::HashSet<String> = lines.iter().cloned().collect();
        for fact in facts {
            let fact = fact.trim().replace(['\r', '\n'], " ");
            if !fact.is_empty() && fact.chars().count() <= limit && known.insert(fact.clone()) {
                lines.push(fact);
            }
        }
        if lines.len() == old_len {
            return Ok(false);
        }
        // Determine the largest suffix of complete facts in one pass; never
        // truncate a fact into a different statement or repeatedly join the list.
        let mut remaining = limit;
        let mut start = lines.len();
        for line in lines.iter().rev() {
            let n = line.chars().count() + usize::from(start < lines.len());
            if n > remaining {
                break;
            }
            remaining -= n;
            start -= 1;
        }
        write_atomic(path, &lines[start..].join("\n"))?;
        Ok(true)
    }
}

fn write_atomic(path: &Path, body: &str) -> io::Result<()> {
    if let Some(dir) = path.parent().filter(|p| !p.as_os_str().is_empty()) {
        fs::create_dir_all(dir)?;
    }
    let tmp = path.with_file_name(format!("{}.tmp", super::history::new_id(".ai-memory")?));
    let mut out = OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(&tmp)?;
    let result = (|| {
        out.write_all(body.as_bytes())?;
        out.flush()?;
        drop(out);
        fs::rename(&tmp, path)
    })();
    if result.is_err() {
        let _ = fs::remove_file(tmp);
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;

    struct Fixture {
        root: PathBuf,
        store: Arc<MemoryStore>,
    }
    impl Fixture {
        fn new() -> Self {
            let root = std::env::temp_dir()
                .join(super::super::history::new_id("nwt-memory-test").unwrap());
            fs::create_dir(&root).unwrap();
            let store = Arc::new(MemoryStore::new(Some(&root.join("ai.json"))));
            Self { root, store }
        }
        fn ticket(&self) -> MemoryTicket {
            self.store.snapshot(1000).0.unwrap()
        }
    }
    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.root);
        }
    }

    #[test]
    fn overlapping_runs_keep_every_fact_and_publish_private_file() {
        let fixture = Fixture::new();
        let start = std::sync::Barrier::new(16);
        std::thread::scope(|scope| {
            for n in 0..16 {
                let t = fixture.ticket();
                let start = &start;
                scope.spawn(move || {
                    start.wait();
                    assert!(t
                        .append(&[format!("fact-{n}"), "shared".into()], 1000)
                        .unwrap());
                });
            }
        });
        let text = fixture.store.read().unwrap();
        assert_eq!(text.lines().count(), 17);
        for n in 0..16 {
            assert!(text.lines().any(|l| l == format!("fact-{n}")));
        }
        let path = fixture.root.join("ai-memory.md");
        assert_eq!(
            fs::metadata(path).unwrap().permissions().mode() & 0o777,
            0o600
        );
        assert_eq!(fs::read_dir(&fixture.root).unwrap().count(), 1);
    }

    #[test]
    fn stale_background_result_cannot_undo_edit_clear_or_disable() {
        let f = Fixture::new();
        for manual in ["保留手工编辑", ""] {
            let old = f.ticket();
            f.store.replace(manual, 100).unwrap();
            assert!(!old.append(&["迟到结果".into()], 100).unwrap());
            assert_eq!(f.store.read().unwrap(), manual);
        }
        let old = f.ticket();
        f.store.invalidate();
        assert!(!old.is_current());
        assert!(!old.append(&["禁用后到达".into()], 100).unwrap());
        assert!(f
            .ticket()
            .append(&["重新开启后的新任务".into()], 100)
            .unwrap());
    }

    #[test]
    fn size_budget_does_not_cut_facts_or_discard_user_edits() {
        let f = Fixture::new();
        f.store.replace("原始内容", 4).unwrap();
        assert!(f.store.replace("超限手工输入", 4).is_err());
        let t = f.ticket();
        assert!(!t.append(&["这条记忆过长".into()], 4).unwrap());
        assert_eq!(f.store.read().unwrap(), "原始内容");
        assert!(t.append(&["甲".into(), "乙丙".into()], 4).unwrap());
        assert_eq!(f.store.read().unwrap(), "甲\n乙丙");
        assert!(!t.append(&["乙丙".into()], 4).unwrap());
        assert_eq!(f.store.snapshot(2).1.as_deref(), Some("乙丙"));
        assert_eq!(f.store.read().unwrap(), "甲\n乙丙");
    }

    #[test]
    fn failed_clear_is_not_acknowledged_and_does_not_invalidate() {
        let f = Fixture::new();
        let t = f.ticket();
        fs::create_dir(f.root.join("ai-memory.md")).unwrap();
        assert!(f.store.replace("", 100).is_err());
        assert!(f.store.read().is_err());
        assert!(t.append(&["未写入".into()], 100).is_err());
        assert!(t.is_current());
    }
}
