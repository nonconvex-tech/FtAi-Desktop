//! 一条输出流的有界队列，同 0.12 的 `stream.ts`：读得慢的跟随者明确失败，之后重新接上从屏幕恢复。

use std::collections::VecDeque;
use std::sync::{Arc, Mutex};

use ftai_remote::RemoteError;
use tokio::sync::Notify;

use crate::types::TerminalFrame;

#[derive(Default)]
struct Queue {
    frames: VecDeque<(TerminalFrame, usize)>,
    bytes: usize,
    closed: bool,
    finished: bool,
    failure: Option<String>,
}

/// 一个跟随者：终端往里推帧，宿主协议的流从里面读。
pub struct TerminalFollower {
    max_bytes: usize,
    queue: Mutex<Queue>,
    wake: Notify,
}

impl TerminalFollower {
    pub fn new(max_bytes: usize) -> Arc<TerminalFollower> {
        Arc::new(TerminalFollower {
            max_bytes,
            queue: Mutex::new(Queue::default()),
            wake: Notify::new(),
        })
    }

    /// 排入一帧；按帧的 JSON 的 UTF-8 字节数计，超过上限时这个跟随者失败。
    pub fn push(&self, frame: TerminalFrame) {
        let mut queue = self.queue.lock().unwrap();
        if queue.closed || queue.finished {
            return;
        }
        let bytes = serde_json::to_string(&frame).map_or(0, |text| text.len());
        if queue.bytes + bytes > self.max_bytes {
            queue.failure = Some(
                "Terminal output consumer exceeded its buffer; reconnect to recover the current screen".into(),
            );
            Self::close_locked(&mut queue);
            drop(queue);
            self.wake.notify_waiters();
            return;
        }
        queue.frames.push_back((frame, bytes));
        queue.bytes += bytes;
        drop(queue);
        self.wake.notify_waiters();
    }

    /// 送完已排的帧（含最后的退出状态）后结束。
    pub fn finish(&self) {
        self.queue.lock().unwrap().finished = true;
        self.wake.notify_waiters();
    }

    /// 停下这个跟随者（不停终端），丢掉已排的帧。
    pub fn close(&self) {
        Self::close_locked(&mut self.queue.lock().unwrap());
        self.wake.notify_waiters();
    }

    fn close_locked(queue: &mut Queue) {
        queue.closed = true;
        queue.frames.clear();
        queue.bytes = 0;
    }

    /// 下一帧；结束时为 None，溢出时报错。
    pub async fn next(&self) -> Option<Result<TerminalFrame, RemoteError>> {
        loop {
            let notified = self.wake.notified();
            {
                let mut queue = self.queue.lock().unwrap();
                if queue.closed {
                    return queue
                        .failure
                        .take()
                        .map(|failure| Err(RemoteError::new("terminal/output-overflow", failure)));
                }
                if let Some((frame, bytes)) = queue.frames.pop_front() {
                    queue.bytes -= bytes;
                    return Some(Ok(frame));
                }
                if queue.finished {
                    return None;
                }
            }
            notified.await;
        }
    }
}

/// 读到结束为止的流；流被丢掉（界面断开）时关掉跟随者。
pub fn read(
    follower: Arc<TerminalFollower>,
) -> impl futures::Stream<Item = Result<TerminalFrame, RemoteError>> {
    struct Closing(Arc<TerminalFollower>);
    impl Drop for Closing {
        fn drop(&mut self) {
            self.0.close();
        }
    }
    futures::stream::unfold(Closing(follower), |closing| async move {
        let item = closing.0.next().await?;
        Some((item, closing))
    })
}
