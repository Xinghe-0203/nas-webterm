//! Metadata only. Never store prompts, shell text, output, credentials, arbitrary
//! request IDs, or provider error strings here. This is an operational record,
//! not a tamper-proof security boundary against the NAS administrator.
use serde::Serialize;
use std::{
    collections::VecDeque,
    fs::{self, OpenOptions},
    io::{self, Write},
    os::unix::fs::{MetadataExt, OpenOptionsExt, PermissionsExt},
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
};

const WINDOW: usize = 128;
const ROTATE: u64 = 1024 * 1024;
#[derive(Clone, Copy, Serialize)]
#[serde(rename_all = "snake_case")]
pub(super) enum Action {
    Started,
    Finished,
    Proposed,
    Armed,
    Approved,
    Skipped,
    Stop,
    Blocked,
    DispatchIntent,
    Dispatched,
    Observed,
    Interrupted,
}
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct Entry {
    at: u64,
    run_id: String,
    step: Option<usize>,
    action: Action,
    exit_code: Option<i32>,
}

pub(super) struct Audit {
    path: Option<PathBuf>,
    recent: Mutex<VecDeque<Entry>>,
    writer: Mutex<()>,
}
impl Audit {
    pub fn new(cfg: Option<&Path>) -> Self {
        Self {
            path: cfg.map(|p| p.with_file_name("ai-audit.jsonl")),
            recent: Mutex::new(VecDeque::new()),
            writer: Mutex::new(()),
        }
    }
    pub fn view(&self) -> serde_json::Value {
        serde_json::json!({"persistent":self.path.is_some(),"events": self.recent.lock().unwrap_or_else(|e|e.into_inner()).iter().rev().cloned().collect::<Vec<_>>()})
    }
    pub async fn record(
        self: &Arc<Self>,
        run: &str,
        step: Option<usize>,
        action: Action,
        exit_code: Option<i32>,
    ) -> io::Result<()> {
        let item = Entry {
            at: super::history::now_millis(),
            run_id: run.to_owned(),
            step,
            action,
            exit_code,
        };
        let this = self.clone();
        tokio::task::spawn_blocking(move || this.record_sync(item))
            .await
            .map_err(io::Error::other)?
    }
    fn record_sync(&self, item: Entry) -> io::Result<()> {
        let _writer = self.writer.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(path) = &self.path {
            if let Some(p) = path.parent().filter(|p| !p.as_os_str().is_empty()) {
                fs::create_dir_all(p)?;
            }
            let open = || -> io::Result<std::fs::File> {
                let f = OpenOptions::new()
                    .append(true)
                    .create(true)
                    .mode(0o600)
                    .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
                    .open(path)?;
                let m = f.metadata()?;
                if !m.is_file() || m.uid() != unsafe { libc::geteuid() } || m.nlink() != 1 {
                    return Err(io::Error::new(
                        io::ErrorKind::PermissionDenied,
                        "invalid audit target",
                    ));
                }
                if m.permissions().mode() & 0o077 != 0 {
                    f.set_permissions(fs::Permissions::from_mode(0o600))?;
                }
                Ok(f)
            };
            let mut f = open()?;
            let mut bytes = serde_json::to_vec(&item)?;
            bytes.push(b'\n');
            if f.metadata()?.len().saturating_add(bytes.len() as u64) > ROTATE {
                drop(f);
                fs::rename(path, path.with_extension("jsonl.1"))?;
                f = open()?;
            }
            f.write_all(&bytes)?;
        }
        let mut recent = self.recent.lock().unwrap_or_else(|e| e.into_inner());
        if recent.len() >= WINDOW {
            recent.pop_front();
        }
        recent.push_back(item);
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn item(i: usize) -> Entry {
        Entry {
            at: 0,
            run_id: "run-fixture".into(),
            step: Some(i),
            action: Action::Proposed,
            exit_code: None,
        }
    }
    #[test]
    fn live_window_is_bounded_newest_first() {
        let audit = Audit::new(None);
        for i in 0..(WINDOW + 10) {
            audit.record_sync(item(i)).unwrap();
        }
        let view = audit.view();
        assert_eq!(view["events"].as_array().unwrap().len(), WINDOW);
        assert_eq!(view["events"][0]["step"], WINDOW + 9);
        assert_eq!(view["events"][WINDOW - 1]["step"], 10);
        assert_eq!(view["persistent"], false);
    }
    #[test]
    fn rotated_private_file_and_failed_write_do_not_invent_success() {
        let root = std::env::temp_dir().join(super::super::history::new_id("audit-test").unwrap());
        fs::create_dir(&root).unwrap();
        let audit = Audit::new(Some(&root.join("ai.json")));
        let path = root.join("ai-audit.jsonl");
        audit.record_sync(item(0)).unwrap();
        OpenOptions::new()
            .write(true)
            .open(&path)
            .unwrap()
            .set_len(ROTATE)
            .unwrap();
        audit.record_sync(item(1)).unwrap();
        assert_eq!(
            fs::metadata(path.with_extension("jsonl.1")).unwrap().len(),
            ROTATE
        );
        assert_eq!(fs::metadata(&path).unwrap().mode() & 0o777, 0o600);
        let e: serde_json::Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
        assert_eq!(e["step"], 1);
        fs::remove_file(&path).unwrap();
        fs::create_dir(&path).unwrap();
        assert!(audit.record_sync(item(2)).is_err());
        assert_eq!(audit.view()["events"][0]["step"], 1);
        fs::remove_dir_all(root).unwrap();
    }
}
