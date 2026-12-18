//! AI 任务的事件总线。
//!
//! 一个 agent 任务会产生一串事件（流式文本、命令卡片、命令输出、完成）。
//! 以前这些事件直接发给一个 mpsc 通道，前端断开就没了：
//!
//! * 手机上切后台、锁屏、地铁里网络抖动 → SSE 断开几秒；
//! * 服务端立刻中止任务，用户回来只看到半截输出，这次的模型调用也白花了；
//! * 客户端重新发消息还会撞上「该会话已有 AI 任务正在运行」。
//!
//! 这里把事件改成「先存下来，再广播」：
//!
//! * [`EventBus::publish`] 把事件追加到环形缓冲，并推给当前所有订阅者；
//! * 客户端断线重连时带上自己的序号，就能**补发漏掉的那几条**，
//!   接着看后面的实时输出，不用重跑任务；
//! * 客户端不在的期间，服务端最多等 [`DISCONNECT_GRACE_SECS`] 秒，
//!   这段时间里任务继续跑完，但**不会执行新命令**（没人看着不该改机器）。
//!
//! 缓冲上限 [`MAX_BUFFERED_BYTES`] / [`MAX_BUFFERED_EVENTS`]：一次任务的
//! 输出通常远小于这个数，超了就把最老的丢掉（宁可少看开头，也不能把内存吃满）。

use std::collections::VecDeque;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use tokio::sync::{mpsc, watch};

/// 缓冲区的字节上限。
///
/// 一条回复可能被模型拆成上千个 `md` 分片，按「条数」限制会太早丢掉开头，
/// 断线重连时就补不全。这里改成按字节算：4MB 足够装下很长的回复，
/// 超出才丢最旧的（宁可少看开头，也不能把内存吃满）。
const MAX_BUFFERED_BYTES: usize = 4 * 1024 * 1024;

/// 缓冲区的条数上限（防止极端情况下海量一字节事件把 Vec 撑爆）。
const MAX_BUFFERED_EVENTS: usize = 20_000;

/// 客户端断开后，服务端最多等它多久（秒）。
///
/// 这段时间里：已经发出的模型输出会存进聊天记录；客户端重新接上就能
/// 接着看。超过这个时间就彻底收尾，不再占用会话名额。
pub const DISCONNECT_GRACE_SECS: u64 = 120;

/// 每个订阅者的通道容量。
const SUB_CHANNEL_CAP: usize = 1024;

/// 事件总线。
pub struct EventBus {
    /// 已产生的事件：(序号, 内容)。序号从 1 开始。
    buffer: Mutex<ReplayBuffer>,
    /// 当前订阅者：(订阅 id, 通道)
    subs: Mutex<Vec<(u64, mpsc::Sender<(u64, String)>)>>,
    /// 订阅者数量（watch：让等待方能被唤醒）
    sub_count: watch::Sender<usize>,
    next_sub_id: AtomicU64,
    /// 任务是否已经结束
    done: AtomicBool,
}

#[derive(Default)]
struct ReplayBuffer {
    events: VecDeque<(u64, String)>,
    bytes: usize,
    seq: u64,
}

impl Default for EventBus {
    fn default() -> Self {
        Self::new()
    }
}

impl EventBus {
    pub fn new() -> Self {
        let (tx, _rx) = watch::channel(0usize);
        Self {
            buffer: Mutex::new(ReplayBuffer::default()),
            subs: Mutex::new(Vec::new()),
            sub_count: tx,
            next_sub_id: AtomicU64::new(0),
            done: AtomicBool::new(false),
        }
    }

    /// 发布一条事件，返回它的序号。
    ///
    /// 事件会被加上 SSE 的 `id:` 字段：客户端据此记住「收到第几条」，
    /// 断线重连时带着这个序号来，服务端把漏掉的补给它。
    pub fn publish(&self, frame: String) -> u64 {
        // 分配序号、存入缓冲、推送按同一顺序完成。VecDeque 淘汰最老帧时
        // 不再每次移动余下的数万帧。
        let mut buf = self.buffer.lock().unwrap_or_else(|e| e.into_inner());
        buf.seq += 1;
        let seq = buf.seq;
        let frame = with_sse_id(&frame, seq);
        buf.bytes += frame.len();
        buf.events.push_back((seq, frame.clone()));
        while buf.bytes > MAX_BUFFERED_BYTES || buf.events.len() > MAX_BUFFERED_EVENTS {
            let Some((_, removed)) = buf.events.pop_front() else { break };
            buf.bytes -= removed.len();
        }

        // 订阅计数必须与列表在同一把锁内更新；锁外通知可能被并发重连
        // 覆盖为旧值，让等待断开的任务一直休眠或反复空转。
        let mut subs = self.subs.lock().unwrap_or_else(|e| e.into_inner());
        let before = subs.len();
        subs.retain(|(_, tx)| !tx.is_closed() && tx.try_send((seq, frame.clone())).is_ok());
        if subs.len() != before {
            self.sub_count.send_replace(subs.len());
        }
        seq
    }

    /// 订阅事件流。返回 `(订阅 id, 接收端)`：调用方用 id 取消订阅。
    ///
    /// 任务已经结束时返回一个**已关闭**的通道：调用方的流会立刻收尾，
    /// 而不是挂在那里永远等不到新事件。
    pub fn subscribe(&self) -> (u64, mpsc::Receiver<(u64, String)>) {
        let (tx, rx) = mpsc::channel(SUB_CHANNEL_CAP);
        let id = self.next_sub_id.fetch_add(1, Ordering::SeqCst) + 1;
        if self.done.load(Ordering::SeqCst) {
            drop(tx);
            return (id, rx);
        }
        let mut subs = self.subs.lock().unwrap_or_else(|e| e.into_inner());
        if !self.done.load(Ordering::SeqCst) {
            subs.retain(|(_, t)| !t.is_closed());
            subs.push((id, tx));
            self.sub_count.send_replace(subs.len());
        }
        (id, rx)
    }

    /// 取消订阅。
    pub fn unsubscribe(&self, id: u64) {
        let mut subs = self.subs.lock().unwrap_or_else(|e| e.into_inner());
        subs.retain(|(i, _)| *i != id);
        self.sub_count.send_replace(subs.len());
    }

    /// 当前有没有客户端在看。
    pub fn has_subscribers(&self) -> bool {
        let mut subs = self.subs.lock().unwrap_or_else(|e| e.into_inner());
        let previous = subs.len();
        subs.retain(|(_, t)| !t.is_closed());
        if subs.len() != previous {
            self.sub_count.send_replace(subs.len());
        }
        !subs.is_empty()
    }

    /// 必须从下一帧开始连续补发；游标超前或缓冲已被裁掉时不能拼接残缺的
    /// 命令卡片、输出或审批状态。调用方应提示重新打开历史，绝不重新执行。
    pub fn replay_since(&self, seq: u64) -> Option<Vec<(u64, String)>> {
        let buf = self.buffer.lock().unwrap_or_else(|e| e.into_inner());
        let oldest_cursor = buf.seq - buf.events.len() as u64;
        if seq < oldest_cursor || seq > buf.seq {
            return None;
        }
        Some(buf.events.iter().skip((seq - oldest_cursor) as usize).cloned().collect())
    }

    /// 等到「一个订阅者都没有」为止。
    ///
    /// 用于「客户端是不是还在」的判断：有人 → 继续；没人 → 进入宽限期。
    pub async fn wait_no_subscribers(&self) {
        let mut rx = self.sub_count.subscribe();
        loop {
            if *rx.borrow_and_update() == 0 {
                return;
            }
            if rx.changed().await.is_err() {
                return;
            }
        }
    }

    /// 任务结束：关闭所有订阅通道，客户端的流自然收尾。
    pub fn mark_done(&self) {
        self.done.store(true, Ordering::SeqCst);
        let mut subs = self.subs.lock().unwrap_or_else(|e| e.into_inner());
        subs.clear();
        self.sub_count.send_replace(0);
    }
}

/// 客户端掉线后的宽限计时器。
///
/// 记录「从什么时候开始没人看着」，让 agent 知道：
/// 该继续等它回来，还是彻底收尾。
pub struct GraceTimer {
    gone_since: Mutex<Option<Instant>>,
}

impl Default for GraceTimer {
    fn default() -> Self {
        Self::new()
    }
}

impl GraceTimer {
    pub fn new() -> Self {
        Self {
            gone_since: Mutex::new(None),
        }
    }

    /// 客户端还在 → 清掉计时。
    pub fn seen(&self) {
        let mut g = self.gone_since.lock().unwrap_or_else(|e| e.into_inner());
        *g = None;
    }

    /// 客户端没了 → 开始计时（第一次调用时记录时刻）。
    pub fn gone(&self) {
        let mut g = self.gone_since.lock().unwrap_or_else(|e| e.into_inner());
        if g.is_none() {
            *g = Some(Instant::now());
        }
    }

    /// 客户端离开多久了。
    pub fn gone_for(&self) -> Option<Duration> {
        let g = self.gone_since.lock().unwrap_or_else(|e| e.into_inner());
        g.map(|t| t.elapsed())
    }

    /// 宽限期是否已过。
    pub fn expired(&self) -> bool {
        self.gone_for()
            .map(|d| d.as_secs() >= DISCONNECT_GRACE_SECS)
            .unwrap_or(false)
    }
}

/// 给 SSE 事件加上 `id:` 字段。
///
/// 事件原文是 `data: {...}\n\n`，这里改成：
/// `id: 3\ndata: {...}\n\n`——标准 SSE 的事件 id，前端读它就知道序号。
fn with_sse_id(frame: &str, seq: u64) -> String {
    if let Some(rest) = frame.strip_prefix("data: ") {
        format!("id: {}\ndata: {}", seq, rest)
    } else {
        frame.to_string()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn publish_and_replay() {
        let bus = EventBus::new();
        bus.publish("a".to_string());
        bus.publish("b".to_string());
        // 从 0 开始补发：全部
        let texts = |v: Vec<(u64, String)>| v.into_iter().map(|(_, f)| f).collect::<Vec<_>>();
        assert_eq!(texts(bus.replay_since(0).unwrap()), vec!["a", "b"]);
        // 从 1 开始：只剩第二条
        assert_eq!(texts(bus.replay_since(1).unwrap()), vec!["b"]);
        // 已经是最新的：没有要补的
        assert!(bus.replay_since(2).unwrap().is_empty());
    }

    #[test]
    fn subscriber_receives_events() {
        let bus = EventBus::new();
        let (id, mut rx) = bus.subscribe();
        assert!(bus.has_subscribers());
        bus.publish("x".to_string());
        assert_eq!(rx.try_recv().ok(), Some((1, "x".to_string())));
        bus.unsubscribe(id);
        assert!(!bus.has_subscribers());
    }

    #[test]
    fn published_event_carries_sse_id() {
        let bus = EventBus::new();
        bus.publish("data: {\"type\":\"md\"}\n\n".to_string());
        let (seq, frame) = bus.replay_since(0).unwrap().into_iter().next().unwrap();
        assert_eq!(seq, 1);
        assert!(frame.starts_with("id: 1\n"));
        assert!(frame.contains("data: {"));
    }

    #[test]
    fn subscribe_after_done_closes_immediately() {
        let bus = EventBus::new();
        bus.mark_done();
        let (_id, mut rx) = bus.subscribe();
        // 任务已结束：订阅通道直接关闭，流不会挂住
        assert!(rx.try_recv().is_err());
        assert!(!bus.has_subscribers());
    }

    #[test]
    fn mark_done_closes_subscribers() {
        let bus = EventBus::new();
        let (_id, mut rx) = bus.subscribe();
        bus.mark_done();
        // 订阅通道被清空 → 客户端的流自然结束
        assert!(rx.try_recv().is_err());
        assert!(!bus.has_subscribers());
    }

    #[test]
    fn unsubscriber_is_removed() {
        let bus = EventBus::new();
        let (id, mut rx) = bus.subscribe();
        assert!(bus.has_subscribers());
        bus.unsubscribe(id);
        assert!(!bus.has_subscribers());
        // 订阅被撤销后，事件不再推给它
        bus.publish("x".to_string());
        assert!(rx.try_recv().is_err());
    }

    #[tokio::test]
    async fn wait_no_subscribers_returns_when_all_leave() {
        let bus = std::sync::Arc::new(EventBus::new());
        let (id, _rx) = bus.subscribe();
        let b = bus.clone();
        let h = tokio::spawn(async move {
            b.wait_no_subscribers().await;
        });
        tokio::time::sleep(Duration::from_millis(50)).await;
        bus.unsubscribe(id);
        tokio::time::timeout(Duration::from_secs(2), h)
            .await
            .expect("应该返回")
            .unwrap();
    }

    #[test]
    fn buffer_keeps_recent_events_under_byte_cap() {
        let bus = EventBus::new();
        // 每条 64KB，发 100 条 = 6.4MB，超过 4MB 上限：最老的应被丢掉，
        // 最新的必须还在（断线重连补发靠的是最近的输出）。
        let payload = "x".repeat(64 * 1024);
        for _ in 0..100 {
            bus.publish(format!("data: {{\"t\":\"{}\"}}\n\n", payload));
        }
        assert!(bus.replay_since(0).is_none(), "不应静默补发缺头的快照");
        let buf = bus.replay_since(50).unwrap();
        assert_eq!(buf.len(), 50);
        assert_eq!(buf[0].0, 51);
        // 最后一条一定在
        assert_eq!(buf.last().unwrap().0, 100);
        // 序号仍然连续可用（客户端带最新序号接回时不会漏）
        assert!(bus.replay_since(buf.last().unwrap().0).unwrap().is_empty());
    }

    #[test]
    fn replay_rejects_future_and_evicted_cursors() {
        let bus = EventBus::new();
        assert!(bus.replay_since(1).is_none());
        bus.publish("a".repeat(MAX_BUFFERED_BYTES + 1));
        assert!(bus.replay_since(0).is_none());
        assert!(bus.replay_since(1).unwrap().is_empty());
        bus.publish("b".into());
        assert_eq!(bus.replay_since(1).unwrap(), vec![(2, "b".into())]);
    }

    #[tokio::test]
    async fn subscriber_pruning_notifies_waiters() {
        let bus = EventBus::new();
        let (_, rx) = bus.subscribe();
        drop(rx);
        assert!(!bus.has_subscribers());
        tokio::time::timeout(Duration::from_millis(200), bus.wait_no_subscribers())
            .await
            .expect("移除掉线订阅后计数应同步归零");
    }

    #[test]
    fn grace_timer_tracks_gone_duration() {
        let t = GraceTimer::new();
        assert!(!t.expired());
        t.gone();
        assert!(!t.expired());
        t.seen();
        assert!(!t.expired());
        assert!(t.gone_for().is_none());
    }

    #[test]
    fn subscriber_that_falls_behind_is_dropped() {
        // 客户端跟不上（通道塞满）时应该被踢掉，而不是悄悄少看内容：
        // 它走重连续传还能补回来。这里用很小的容量验证行为。
        let bus = EventBus::new();
        let (id, _rx) = bus.subscribe();
        // 填满通道（容量 1024）+ 再多发一条
        for _ in 0..SUB_CHANNEL_CAP + 10 {
            bus.publish("x".to_string());
        }
        // 没有读的一方已被移除
        assert!(!bus.has_subscribers());
        // 再取消也不会出问题
        bus.unsubscribe(id);
    }

}
