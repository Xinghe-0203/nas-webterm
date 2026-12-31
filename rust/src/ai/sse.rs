//! Bounded SSE framing shared by both provider protocols. A TCP read, JSON
//! line, or clean EOF is not an event: only a blank line dispatches its data.
//! https://html.spec.whatwg.org/multipage/server-sent-events.html#parsing-an-event-stream
use std::io;
use tokio::io::{AsyncBufReadExt, AsyncRead, AsyncReadExt, BufReader, Take};

pub(super) const MAX_EVENT: usize = 4 * 1024 * 1024;
const MAX_STREAM: usize = 32 * 1024 * 1024;
fn invalid(msg: &'static str) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, msg)
}
const LARGE: &str = "模型事件流超过安全大小上限，本轮未执行。";

pub(super) struct Frame {
    pub name: String,
    pub data: String,
    pub raw_error: bool,
}

pub(super) struct Frames<R: AsyncRead + Unpin> {
    reader: Take<BufReader<R>>,
    skip_lf: bool,
    first: bool,
    dispatched: bool,
}

impl<R: AsyncRead + Unpin> Frames<R> {
    pub fn new(reader: R) -> Self {
        Self {
            reader: BufReader::new(reader).take(MAX_STREAM as u64 + 1),
            skip_lf: false,
            first: true,
            dispatched: false,
        }
    }

    /// A CR dispatches the line immediately (an upstream might pause here).
    /// Suppress exactly one following LF, even if it arrived in another read.
    async fn line(&mut self) -> io::Result<Option<String>> {
        let mut out = Vec::new();
        loop {
            if self.reader.limit() == 0 {
                return Err(invalid(LARGE));
            }
            let bytes = self.reader.fill_buf().await?;
            if bytes.is_empty() {
                if out.is_empty() {
                    return Ok(None);
                }
                break;
            }
            if std::mem::take(&mut self.skip_lf) && bytes[0] == b'\n' {
                self.reader.consume(1);
                continue;
            }
            let end = bytes.iter().position(|b| matches!(b, b'\r' | b'\n'));
            let n = end.unwrap_or(bytes.len());
            if out.len().saturating_add(n) > MAX_EVENT {
                return Err(invalid(LARGE));
            }
            out.extend_from_slice(&bytes[..n]);
            self.skip_lf = end.is_some() && bytes[n] == b'\r';
            self.reader.consume(n + usize::from(end.is_some()));
            if end.is_some() {
                break;
            }
        }
        if self.reader.limit() == 0 {
            return Err(invalid(LARGE));
        }
        let s = String::from_utf8(out).map_err(|_| invalid("模型响应不是有效的 UTF-8"))?;
        Ok(Some(s))
    }

    pub async fn next(&mut self) -> io::Result<Option<Frame>> {
        let mut name = String::new();
        let mut data = String::new();
        while let Some(line) = self.line().await? {
            let line = if std::mem::take(&mut self.first) {
                line.strip_prefix('\u{feff}').unwrap_or(&line)
            } else {
                &line
            };
            if line.is_empty() {
                if !data.is_empty() {
                    data.pop(); // Exactly the last newline inserted by a data field.
                    self.dispatched = true;
                    return Ok(Some(Frame {
                        name,
                        data,
                        raw_error: false,
                    }));
                }
                name.clear();
                continue;
            }
            if line.starts_with(':') {
                continue;
            }
            // Upstream errors often use plain (possibly pretty-printed) JSON
            // even when SSE was requested. Never reinterpret such a body as
            // a completed model response; the caller must recognize an error.
            if !self.dispatched
                && data.is_empty()
                && name.is_empty()
                && line.trim_start().starts_with('{')
            {
                let mut raw = line.to_owned();
                raw.push('\n');
                let remaining = MAX_EVENT.saturating_sub(raw.len()) as u64;
                (&mut self.reader)
                    .take(remaining + 1)
                    .read_to_string(&mut raw)
                    .await?;
                if self.reader.limit() == 0 || raw.len() > MAX_EVENT {
                    return Err(invalid(LARGE));
                }
                self.dispatched = true;
                return Ok(Some(Frame {
                    name,
                    data: raw,
                    raw_error: true,
                }));
            }
            let (field, s) = line.split_once(':').unwrap_or((line, ""));
            let s = s.strip_prefix(' ').unwrap_or(s);
            match field {
                "data" => {
                    if data.len().saturating_add(s.len()).saturating_add(1) > MAX_EVENT {
                        return Err(invalid(LARGE));
                    }
                    data.push_str(s);
                    data.push('\n');
                }
                // SSE replaces the event type buffer on every event field.
                "event" => {
                    name.clear();
                    name.push_str(s);
                }
                // Ignore provider extension fields (including valueless ones),
                // never their contents as model data. Reject bare JSON/HTML,
                // binary junk, or indented JSON lines mixed into an SSE frame.
                _ if valid_extension_name(field) => (),
                _ => return Err(invalid("模型返回了无法识别的事件流字段，本轮未执行。")),
            }
        }
        if !name.is_empty() || !data.is_empty() {
            return Err(invalid("模型事件流在空行前中断，本轮未执行。"));
        }
        Ok(None)
    }
}

fn valid_extension_name(field: &str) -> bool {
    let mut bytes = field.bytes();
    bytes.next().is_some_and(|b| b.is_ascii_alphabetic())
        && bytes.all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-' | b'.'))
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{duplex, AsyncWriteExt};

    #[tokio::test]
    async fn splits_crlf_and_multibyte_utf8_at_every_boundary() {
        let wire = "\u{feff}: ping\r\nid: 73\rdata: 一\r\ndata: 二\r\rretry: 5\ndata: three\n\n";
        let (mut writer, input) = duplex(1);
        let sender = tokio::spawn(async move {
            writer.write_all(wire.as_bytes()).await.unwrap();
        });
        let mut reader = Frames::new(input);
        let first = reader.next().await.unwrap().unwrap();
        assert_eq!(first.data, "一\n二");
        assert_eq!(reader.next().await.unwrap().unwrap().data, "three");
        assert!(reader.next().await.unwrap().is_none());
        sender.await.unwrap();
    }

    #[tokio::test]
    async fn extensions_never_contribute_data_and_last_event_field_wins() {
        let wire = "trace-id: 7\nevent: first\nx-ping\nvendor.extra: ignored\nevent: message_delta\ndata: complete\n\n";
        let mut reader = Frames::new(wire.as_bytes());
        let frame = reader.next().await.unwrap().unwrap();
        assert_eq!(
            (frame.name.as_str(), frame.data.as_str()),
            ("message_delta", "complete")
        );
        assert!(reader.next().await.unwrap().is_none());
    }

    #[tokio::test]
    async fn truncated_or_oversized_events_never_dispatch() {
        for raw in [
            "data: x",
            "event: message\ndata: x\n",
            "data:\r",
            "data: start\n{\"raw\":42}\ndata: end\n\n",
        ] {
            assert!(Frames::new(raw.as_bytes()).next().await.is_err(), "{raw:?}");
        }
        let big = format!("data: {}\n\n", "x".repeat(MAX_EVENT + 1));
        assert!(Frames::new(big.as_bytes()).next().await.is_err());
        let part = format!("data: {}\n", "x".repeat(MAX_EVENT / 2));
        let big = format!("{part}{part}\n");
        assert!(Frames::new(big.as_bytes()).next().await.is_err());
    }
}
