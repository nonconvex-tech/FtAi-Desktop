//! 一个 PTY、它的有界无头屏幕与可断开重连的界面跟随者，同 0.12 的 `terminal.ts`。
//!
//! 进程的生命与跟随者、界面组件的生命无关：断开只是不再读。写入、改尺寸、输出与接上时的屏幕快照按同一个顺序排队，
//! 快照与之后的输出前后衔接、不重不漏。最新接上的跟随者拿输入控制权，旧的变成只读。

use std::sync::{Arc, Mutex};

use ftai_remote::RemoteError;
use futures::FutureExt;
use futures::future::{BoxFuture, Shared};
use tokio::sync::mpsc;

use crate::follower::TerminalFollower;
use crate::process::{ProcessControl, ProcessHandle};
use crate::retention::{Failed, RetentionPolicy, TerminalRetention};
use crate::screen::Screen;
use crate::types::{
    TerminalFrame, TerminalRetentionFrame, TerminalState, WebTerminalInfo, control_unavailable,
};

type Closing = Shared<BoxFuture<'static, Result<(), RemoteError>>>;

struct State {
    info: WebTerminalInfo,
    screen: Screen,
    sequence: u64,
    followers: Vec<(u64, Arc<TerminalFollower>)>,
    next_follower: u64,
    /// 拿输入控制权的接入：接入 id 与它的跟随者。
    controller: Option<(String, u64)>,
    closing: Option<Closing>,
    retention: Option<TerminalRetention>,
}

struct Inner {
    control: Arc<dyn ProcessControl>,
    max_buffered_bytes: usize,
    state: Mutex<State>,
    /// 写入、改尺寸、输出与快照的顺序（tokio 的锁按先来后到）。
    operations: tokio::sync::Mutex<()>,
    /// 输出读完、退出状态发出后完成。
    drained: Shared<BoxFuture<'static, ()>>,
}

impl Inner {
    fn broadcast(state: &State, frame: &TerminalFrame) {
        for (_, follower) in &state.followers {
            follower.push(frame.clone());
        }
    }
}

#[derive(Clone)]
pub struct BrowserTerminal {
    inner: Arc<Inner>,
}

impl BrowserTerminal {
    pub fn new(
        handle: ProcessHandle,
        info: WebTerminalInfo,
        scrollback: usize,
        max_buffered_bytes: usize,
    ) -> BrowserTerminal {
        let ProcessHandle {
            output,
            done,
            control,
        } = handle;
        let (ready, started) = tokio::sync::oneshot::channel::<Arc<Inner>>();
        // 消费输出的任务要拿到 Inner，而 Inner 里存着它的完成信号：先起任务，再把 Inner 交给它
        let drained = async move {
            if let Ok(inner) = started.await {
                consume(inner, output, done).await;
            }
        }
        .boxed()
        .shared();
        let inner = Arc::new(Inner {
            control,
            max_buffered_bytes,
            state: Mutex::new(State {
                screen: Screen::new(info.cols, info.rows, scrollback),
                info,
                sequence: 0,
                followers: Vec::new(),
                next_follower: 0,
                controller: None,
                closing: None,
                retention: None,
            }),
            operations: tokio::sync::Mutex::new(()),
            drained: drained.clone(),
        });
        let _ = ready.send(inner.clone());
        tokio::spawn(drained);
        BrowserTerminal { inner }
    }

    pub fn info(&self) -> WebTerminalInfo {
        self.inner.state.lock().unwrap().info.clone()
    }

    /// 分配交到会话名下之后才开始监控：`closing` 在任何异步清理之前把 id 标为关闭，`closed` 删掉持有者的记录，
    /// `failed` 收后台清理的失败。
    pub fn monitor(
        &self,
        policy: RetentionPolicy,
        closing: Arc<dyn Fn() + Send + Sync>,
        closed: Arc<dyn Fn() + Send + Sync>,
        failed: Failed,
    ) {
        let control = self.inner.control.clone();
        // 回收方存在终端里，它回头引用终端只用弱引用，终端删掉后不互相留着
        let terminal = Arc::downgrade(&self.inner);
        let retention = TerminalRetention::new(
            policy,
            Arc::new(move || control.inspect_activity()),
            Arc::new(move || {
                let terminal = terminal.upgrade().map(|inner| BrowserTerminal { inner });
                let closing = closing.clone();
                let closed = closed.clone();
                async move {
                    closing();
                    if let Some(terminal) = terminal {
                        terminal.close_process().await?;
                    }
                    closed();
                    Ok(())
                }
                .boxed()
            }),
            failed,
        );
        self.inner.state.lock().unwrap().retention = Some(retention);
    }

    /// 窗口持有这个已提交的终端（与屏幕订阅无关）。
    pub fn retain(
        &self,
    ) -> Result<
        futures::stream::BoxStream<'static, Result<TerminalRetentionFrame, RemoteError>>,
        RemoteError,
    > {
        use futures::StreamExt;
        let retention = self.inner.state.lock().unwrap().retention.clone();
        match retention {
            Some(retention) => Ok(retention.retain()?.boxed()),
            None => Err(RemoteError::internal("Terminal has not been committed")),
        }
    }

    /// 接上并拿输入控制权（之前的接入变成只读）：先给一致的屏幕快照，再按序给输出与状态变化。
    /// 流被丢掉（界面断开）只是不再读，不结束进程；还没拿到快照就丢掉的接入不改变控制权。
    pub fn follow(
        &self,
        attachment: String,
    ) -> futures::stream::BoxStream<'static, Result<TerminalFrame, RemoteError>> {
        use futures::StreamExt;
        enum Step {
            Start(Arc<Inner>, String),
            Following(Attached),
        }
        let follower = TerminalFollower::new(self.inner.max_buffered_bytes);
        futures::stream::unfold(Step::Start(self.inner.clone(), attachment), move |step| {
            let follower = follower.clone();
            async move {
                match step {
                    Step::Start(inner, attachment) => {
                        let _ordered = inner.operations.lock().await;
                        let (snapshot, attached) = {
                            let mut state = inner.state.lock().unwrap();
                            let id = state.next_follower;
                            state.next_follower += 1;
                            state.controller = Some((attachment.clone(), id));
                            state.info.controller_id = Some(attachment);
                            let changed = TerminalFrame::State {
                                info: state.info.clone(),
                            };
                            Inner::broadcast(&state, &changed);
                            let screen = state.screen.serialize();
                            let snapshot = TerminalFrame::Snapshot {
                                sequence: state.sequence,
                                screen,
                                info: state.info.clone(),
                            };
                            state.followers.push((id, follower.clone()));
                            (
                                snapshot,
                                Attached {
                                    inner: inner.clone(),
                                    id,
                                    follower,
                                },
                            )
                        };
                        Some((Ok(snapshot), Step::Following(attached)))
                    }
                    Step::Following(attached) => {
                        let item = attached.follower.next().await?;
                        Some((item, Step::Following(attached)))
                    }
                }
            }
        })
        .boxed()
    }

    /// 原样交给 shell 的输入（含 Tab 补全与控制字符）。
    pub async fn write(&self, attachment: &str, data: String) -> Result<(), RemoteError> {
        let retention = self.inner.state.lock().unwrap().retention.clone();
        if let Some(retention) = retention {
            retention.invalidate();
        }
        let _ordered = self.inner.operations.lock().await;
        self.require_controller(attachment)?;
        self.inner
            .control
            .write(data)
            .await
            .map_err(RemoteError::internal)
    }

    /// 改 PTY 与恢复用屏幕的尺寸，与输出同一个顺序。
    pub async fn resize(&self, attachment: &str, cols: u16, rows: u16) -> Result<(), RemoteError> {
        let _ordered = self.inner.operations.lock().await;
        self.require_controller(attachment)?;
        self.inner
            .control
            .resize(cols, rows)
            .await
            .map_err(RemoteError::internal)?;
        let mut state = self.inner.state.lock().unwrap();
        state.screen.resize(cols, rows);
        state.info.cols = cols;
        state.info.rows = rows;
        let changed = TerminalFrame::State {
            info: state.info.clone(),
        };
        Inner::broadcast(&state, &changed);
        Ok(())
    }

    /// 改显示名，推给所有接上的界面。
    pub fn rename(&self, title: String) {
        let mut state = self.inner.state.lock().unwrap();
        state.info.title = title;
        let changed = TerminalFrame::State {
            info: state.info.clone(),
        };
        Inner::broadcast(&state, &changed);
    }

    /// 结束进程（整组）再放掉屏幕；失败可以重试。已提交的终端经回收方关（它在关之前就把 id 标为关闭）。
    pub async fn close(&self) -> Result<(), RemoteError> {
        let retention = self.inner.state.lock().unwrap().retention.clone();
        match retention {
            Some(retention) => retention.close().await,
            None => self.close_process().await,
        }
    }

    /// 停下无人值守的回收计时，等进程清理结束。
    pub async fn dispose(&self) -> Result<(), RemoteError> {
        let retention = self.inner.state.lock().unwrap().retention.clone();
        match retention {
            Some(retention) => retention.dispose().await,
            None => self.close_process().await,
        }
    }

    fn close_process(&self) -> Closing {
        let mut state = self.inner.state.lock().unwrap();
        if let Some(closing) = &state.closing {
            return closing.clone();
        }
        let inner = self.inner.clone();
        // 清理在单独的任务里跑完，等它的调用方走开也不停在半路
        let task = tokio::spawn(async move {
            if let Err(error) = inner.control.terminate().await {
                inner.state.lock().unwrap().closing = None;
                return Err(RemoteError::internal(error));
            }
            // 进程已经结束，PTY 的输出流正常会随之关闭；个别平台/环境下读取端可能不再推进。
            // 兜底等一小会儿就走，否则会话的 owner 永远收不了尾，这个会话的终端也一直建不出来。
            if tokio::time::timeout(std::time::Duration::from_secs(5), inner.drained.clone())
                .await
                .is_err()
            {
                tracing::warn!("terminal output did not drain after the process exited");
            }
            let mut state = inner.state.lock().unwrap();
            for (_, follower) in state.followers.drain(..) {
                follower.finish();
            }
            Ok(())
        });
        let closing = async move {
            task.await
                .unwrap_or_else(|error| Err(RemoteError::internal(error)))
        }
        .boxed()
        .shared();
        state.closing = Some(closing.clone());
        closing
    }

    fn require_controller(&self, attachment: &str) -> Result<(), RemoteError> {
        let state = self.inner.state.lock().unwrap();
        if state.closing.is_some() || state.info.state != TerminalState::Running {
            return Err(control_unavailable(
                "not-running",
                "Terminal is not running",
            ));
        }
        if state.controller.as_ref().map(|(id, _)| id.as_str()) != Some(attachment) {
            return Err(control_unavailable(
                "read-only",
                "Terminal input is controlled by another attachment",
            ));
        }
        Ok(())
    }
}

/// 一个已登记的跟随者：丢掉时摘下它，拿着控制权的话交出控制权。
struct Attached {
    inner: Arc<Inner>,
    id: u64,
    follower: Arc<TerminalFollower>,
}

impl Drop for Attached {
    fn drop(&mut self) {
        self.follower.close();
        let mut state = self.inner.state.lock().unwrap();
        state.followers.retain(|(id, _)| *id != self.id);
        if state
            .controller
            .as_ref()
            .is_some_and(|(_, follower)| *follower == self.id)
        {
            state.controller = None;
            state.info.controller_id = None;
            let changed = TerminalFrame::State {
                info: state.info.clone(),
            };
            Inner::broadcast(&state, &changed);
        }
    }
}

/// 读完输出（按 UTF-8 流式解码，跨块的多字节字符拼好；结尾不完整的按替换字符），再发出退出状态。
async fn consume(
    inner: Arc<Inner>,
    mut output: mpsc::UnboundedReceiver<Result<Vec<u8>, String>>,
    done: BoxFuture<'static, Result<i32, String>>,
) {
    let mut pending = Vec::new();
    let mut failure = None;
    while let Some(chunk) = output.recv().await {
        match chunk {
            Ok(bytes) => {
                pending.extend(bytes);
                let text = decode(&mut pending, false);
                emit(&inner, text).await;
            }
            Err(error) => {
                failure = Some(error);
                break;
            }
        }
    }
    let rest = decode(&mut pending, true);
    emit(&inner, rest).await;
    let outcome = match failure {
        Some(error) => Err(error),
        None => done.await,
    };
    let mut state = inner.state.lock().unwrap();
    match outcome {
        Ok(code) => {
            state.info.state = TerminalState::Exited;
            state.info.exit_code = Some(code);
        }
        Err(error) => {
            state.info.state = TerminalState::Failed;
            state.info.error = Some(error);
        }
    }
    let changed = TerminalFrame::State {
        info: state.info.clone(),
    };
    Inner::broadcast(&state, &changed);
}

async fn emit(inner: &Arc<Inner>, data: String) {
    if data.is_empty() {
        return;
    }
    let _ordered = inner.operations.lock().await;
    let mut state = inner.state.lock().unwrap();
    state.screen.write(&data);
    state.sequence += 1;
    let frame = TerminalFrame::Output {
        sequence: state.sequence,
        data,
    };
    Inner::broadcast(&state, &frame);
}

/// 解出 `pending` 里完整的 UTF-8，非法字节换成 U+FFFD；不完整的尾部留到下一块，`flush` 时也按 U+FFFD（同 TextDecoder）。
/// 开头的 BOM 原样保留。
fn decode(pending: &mut Vec<u8>, flush: bool) -> String {
    let mut text = String::new();
    let mut rest: &[u8] = pending;
    loop {
        match std::str::from_utf8(rest) {
            Ok(valid) => {
                text.push_str(valid);
                rest = &[];
                break;
            }
            Err(error) => {
                let (valid, after) = rest.split_at(error.valid_up_to());
                text.push_str(std::str::from_utf8(valid).unwrap_or_default());
                match error.error_len() {
                    Some(length) => {
                        text.push('\u{FFFD}');
                        rest = &after[length..];
                    }
                    None if flush => {
                        text.push('\u{FFFD}');
                        rest = &[];
                        break;
                    }
                    None => {
                        rest = after;
                        break;
                    }
                }
            }
        }
    }
    *pending = rest.to_vec();
    text
}
