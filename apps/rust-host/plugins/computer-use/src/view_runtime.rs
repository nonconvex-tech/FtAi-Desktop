//! 画中画在插件里的运行部分：按动作更新卡片、驱动真实屏幕上的光标，以及给界面的五个远程方法
//! （`views`、`frames`、`focusWindow`、`cursorSetting`、`setCursorSetting`）的实现。卡片的规则在
//! [`crate::views::ViewBoard`]，这里只管接线。
//!
//! # 顺序
//!
//! 工具调用结束、本轮结束、帧推送里窗口关掉、开关关掉，都只往一个队列里放一件事（[`ViewJob`]），由插件起的
//! 一个后台任务按先后处理：查窗口、取图标、发 `cursor.show` / `cursor.hide` 都在这个任务里做，
//! 工具调用本身不等它们，模型这一步不因画中画变慢；先后也不会乱（上一步的光标不会在下一步之后才到，
//! 本轮结束一定排在本轮最后一个动作之后）。
//!
//! 界面的 `frames`、`focusWindow` 不等这个队列，按此刻板上的卡片认窗口：界面只对已经推出去的
//! 卡片调它们，卡片此刻一定在板上。
//!
//! # 时刻
//!
//! 卡片的 `activeAt` 用墙钟（Unix 毫秒），画中画核心按它排叠放；完成态保留 30 秒用插件启动起算的单调时钟
//! （`Views::monotonic_ms`），用户改系统时间不影响。
//!
//! # 盯窗口
//!
//! 照 Codex：板上每张卡片的窗口都由小程序盯着（`view.watch`，一个窗口一路连接），窗口关掉的当下（不论是用户还是
//! 模型的动作关的）推一行结束行，插件往队列里放一件「窗口关掉」，卡片立刻退场、光标在它上面就一起隐藏。这是卡片因
//! 窗口关掉退场的唯一一条路：不在最前、没在取流的卡片和本轮结束后 30 秒内的完成态卡片也不必等 agent 的下一次动作，
//! 动作之后、本轮结束时也不再逐个应用查 `app.windows` 核对（一次是一遍无障碍枚举，要进小程序的串行锁，和模型的
//! 下一步抢）。不为不认 `view.watch` 的旧版小程序留退路：宿主第一次连小程序之前会按代码签名摘要停掉与安装包里
//! 不一致的那个（`relocate`），正式版连不上旧版。
//!
//! 后台任务每处理完一件事就对一次账：板上有、还没在盯的窗口开一路，卡片已经退场的那一路断开（小程序随之停止）；
//! 最早一张完成态卡片满 30 秒的那一刻再对一次。各路都挂在后台任务自己的任务集上，插件停用时随它一起中止。
//! 一路意外断开（小程序崩溃、闲置退出、回了错误）时，下一次对账时板上还有这个窗口就重新开。
//!
//! # 光标
//!
//! 每个会话（子 agent 与父对话各算一个）在真实屏幕上有自己的光标，跟着它最近一次带落点的动作走；一个窗口上只留
//! 一个光标，后来的会话显示到同一窗口时，原来停在上面的那个由小程序收掉。插件记着每个会话的光标属于哪一轮、停在哪个
//! 窗口（[`CursorOwners`]）：
//!
//! - 每次带落点的动作之后发带本会话 `caller` 的 `cursor.show`（开关关着就不发），成功后记下；同一窗口上被替掉的
//!   会话只去掉记录，不再发隐藏；
//! - 本轮结束、托盘停止（或别的对话回收没写下 `turn/end` 的一轮、已停止的一轮，见 `ComputerUse::owner_turn_state_of`）
//!   时，光标属于不晚于这一轮的才给这个会话发带 `caller` 的 `cursor.hide`；它所在的窗口关掉时给停在上面的会话发；
//! - 关掉开关、插件停用时清空记录，发一次带 `all` 的 `cursor.hide`，小程序收掉全部光标。
//!
//! 无人值守的轮次照常显示（画中画显不显示由核心判断）。每次带落点的动作都重新发，不按「已经显示着」省掉：小程序
//! 可能崩溃重启过，屏幕上已经没有光标。

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Mutex, Weak};
use std::time::{Duration, Instant};

use cu_protocol::{AppIconResult, AppWindowsResult, Caller, ErrorCode, Method, ViewStreamLine};
use ftai_remote::RemoteError;
use futures::Stream;
use serde_json::{Value, json};
use tokio::sync::{broadcast, mpsc};
use tokio::task::{AbortHandle, JoinSet};

use crate::cursor_setting::{CursorSetting, CursorSettingStore};
use crate::cursors::CursorOwners;
use crate::helper::{HelperClient, HelperStream};
use crate::views::{FrameItem, FramesParams, Touch, ViewBoard, ViewCard, icon_data_url};
use crate::{CallFailure, ComputerUse};

/// 卡片变化的通知最多积压几条；积压满了（`Lagged`）时订阅方按变了重算一次，不会漏推。
const CHANGES_CAPACITY: usize = 64;

/// 画中画在插件里的状态。随插件一起建、一起没。
pub(crate) struct Views {
    board: Mutex<ViewBoard>,
    /// 插件启动的时刻：完成态保留时长的单调时钟从它算起。
    clock: Instant,
    /// 哪个会话的卡片可能变了（会话 id）：`views` 的流各自订阅、重算。
    changes: broadcast::Sender<String>,
    jobs: mpsc::UnboundedSender<ViewJob>,
    /// 工具调用执行中从小程序回复里看到的窗口与落点（调用 id → 观察），调用结束时取走。
    observed: Mutex<HashMap<String, Observed>>,
    /// 应用图标（小写包名 → 卡片的 `icon`；取过但没有图标时为 `None`）。每个应用只取一次，不失效。
    icons: Mutex<HashMap<String, Option<String>>>,
    /// 真实屏幕上的光标归谁：每个会话一个，记轮次与窗口号。
    cursors: Mutex<CursorOwners>,
    pub(crate) setting: CursorSettingStore,
}

/// 一次工具调用里，从小程序的回复看到的东西（给卡片用，不进模型的结果）。
#[derive(Debug, Clone, Default)]
pub(crate) struct Observed {
    /// 实际读的窗口（读状态不给窗口号时由小程序挑）。
    pub(crate) window_id: Option<u32>,
    /// 动作回报的落点（窗口内坐标）。
    pub(crate) landing: Option<(f64, f64)>,
}

/// 后台任务按先后处理的事。
pub(crate) enum ViewJob {
    /// 一次要取占用、落在窗口上的工具调用结束了。
    AfterCall(AfterCall),
    /// 这个会话的这一轮结束了。`reason` 是 `turn/end` 里 `reason.kind` 的原值，取不到时为 `None`
    /// （怎么分类由 [`ViewBoard::turn_ended`] 定，这里不预先判断）。
    TurnEnded {
        session_id: String,
        turn: u64,
        reason: Option<String>,
    },
    /// 这个会话这一轮的电脑操控被停掉了：托盘或横幅的「停止使用」（这一轮本身继续），或者别的对话回收了已停止的一轮、
    /// 没写下 `turn/end` 就结束的一轮（后者之后不会再有 `turn/end`）。
    TurnStopped { session_id: String, turn: u64 },
    /// 盯窗口（`view.watch`）推来结束行：这个窗口关掉了。
    WindowClosed { window_id: u32 },
    /// 设置里关掉了「在屏幕上显示操控光标」。
    HideCursor,
}

pub(crate) struct AfterCall {
    pub(crate) session_id: String,
    pub(crate) turn: u64,
    pub(crate) bundle_id: String,
    pub(crate) window_id: Option<u32>,
    pub(crate) landing: Option<(f64, f64)>,
    pub(crate) click: bool,
    pub(crate) succeeded: bool,
    /// 调用结束的时刻（Unix 毫秒），当卡片的 `activeAt`。
    pub(crate) at_ms: u64,
}

/// 动作之后查一次落到的应用的窗口的结果。
enum WindowsCheck {
    /// 这个应用此刻的窗口：窗口号与尺寸（单位点）。
    Open(Vec<(u32, (f64, f64))>),
    /// 应用整个退出了（`app_not_found`）：它的窗口都按关掉处理。
    Gone,
    /// 查不到（超时、连不上小程序、别的错误）：按还开着处理，宁可多出一张卡片。
    Unknown,
}

impl Views {
    /// 建状态与后台任务的收件端。`settings` 是光标开关文件的位置。
    pub(crate) fn new(settings: PathBuf) -> (Views, mpsc::UnboundedReceiver<ViewJob>) {
        let (jobs, receiver) = mpsc::unbounded_channel();
        let views = Views {
            board: Mutex::new(ViewBoard::new()),
            clock: Instant::now(),
            changes: broadcast::channel(CHANGES_CAPACITY).0,
            jobs,
            observed: Mutex::new(HashMap::new()),
            icons: Mutex::new(HashMap::new()),
            cursors: Mutex::new(CursorOwners::new()),
            setting: CursorSettingStore::new(settings),
        };
        (views, receiver)
    }

    /// 单调时钟的毫秒数（插件启动起算）：完成态保留时长只用它。
    fn monotonic_ms(&self) -> u64 {
        u64::try_from(self.clock.elapsed().as_millis()).unwrap_or(u64::MAX)
    }

    pub(crate) fn enqueue(&self, job: ViewJob) {
        // 后台任务随插件停用而结束，之后放进来的事没人处理，丢掉即可。
        let _ = self.jobs.send(job);
    }

    /// 记下这次调用从小程序回复里看到的窗口与落点（只在调用成功时记）。
    pub(crate) fn observe(&self, call_id: &str, observed: Observed) {
        self.observed
            .lock()
            .unwrap()
            .insert(call_id.to_string(), observed);
    }

    pub(crate) fn take_observed(&self, call_id: &str) -> Observed {
        self.observed
            .lock()
            .unwrap()
            .remove(call_id)
            .unwrap_or_default()
    }

    fn notify(&self, sessions: impl IntoIterator<Item = String>) {
        for session in sessions {
            // 没有订阅者时发送失败，正常情况。
            let _ = self.changes.send(session);
        }
    }

    fn cards(&self, session_id: &str) -> Vec<ViewCard> {
        let now = self.monotonic_ms();
        self.board.lock().unwrap().cards(session_id, now)
    }

    fn bundle_of(&self, session_id: &str, window_id: u32) -> Option<String> {
        let now = self.monotonic_ms();
        self.board
            .lock()
            .unwrap()
            .bundle_of(session_id, window_id, now)
    }

    /// 插件停用：清空光标记录，返回屏幕上原来还有没有光标（要不要发一次全部收的 `cursor.hide`）。
    pub(crate) fn clear_cursors(&self) -> bool {
        self.cursors.lock().unwrap().clear()
    }
}

/// 插件为卡片的窗口开着的 `view.watch`（见模块文档「盯窗口」）。只在后台任务里用：任务集随后台任务一起丢弃，
/// 丢弃即中止各路，连接随之关掉。
#[derive(Default)]
struct Watches {
    tasks: JoinSet<(u32, WatchEnd)>,
    /// 窗口号 → 盯它的那一路。
    running: HashMap<u32, AbortHandle>,
    /// 最早一张完成态卡片满保留时长的时刻：到点再对一次账，过期的卡片不再盯。
    expiry: Option<tokio::time::Instant>,
}

/// 一路 `view.watch` 怎么结束的。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum WatchEnd {
    /// 小程序推来结束行：窗口关掉了（已经放进队列）。
    Closed,
    /// 连不上、没推结束行就断开（崩溃、退出）、回了错误：下次对账时板上还有这个窗口就重新开。
    Lost,
}

/// 插件起的后台任务：按先后处理 [`ViewJob`]，处理完一件就对一次该盯的窗口（见模块文档「盯窗口」）。只拿插件的弱引用，
/// 插件停用后随作用域一起被中止，开着的各路盯窗口随之断开。
pub(crate) async fn run_view_jobs(
    service: Weak<ComputerUse>,
    mut jobs: mpsc::UnboundedReceiver<ViewJob>,
) {
    let mut watches = Watches::default();
    loop {
        let expiry = watches.expiry;
        tokio::select! {
            job = jobs.recv() => {
                let Some(job) = job else {
                    return;
                };
                let Some(service) = service.upgrade() else {
                    return;
                };
                service.handle_view_job(job).await;
                service.sync_watches(&mut watches).await;
            }
            Some(finished) = watches.tasks.join_next(), if !watches.tasks.is_empty() => {
                // 一路自己结束了：从记录里去掉，之后对账时板上还有它就重新开一路。卡片退场时中止的那几路回 `Err`，
                // 对账时已从记录里去掉，不用再管。
                if let Ok((window_id, _)) = finished {
                    watches.running.remove(&window_id);
                }
            }
            () = tokio::time::sleep_until(expiry.unwrap_or_else(tokio::time::Instant::now)), if expiry.is_some() => {
                let Some(service) = service.upgrade() else {
                    return;
                };
                service.sync_watches(&mut watches).await;
            }
        }
    }
}

/// 一路 `view.watch`：等到结束行（窗口关掉）就往队列里放一件「窗口关掉」，卡片随之立刻退场。交回窗口号与怎么结束的。
async fn watch_window(
    socket: PathBuf,
    app: Option<PathBuf>,
    window_id: u32,
    bundle_id: String,
    jobs: mpsc::UnboundedSender<ViewJob>,
) -> (u32, WatchEnd) {
    let end = watch_until_closed(socket, app, window_id, &bundle_id).await;
    if end == WatchEnd::Closed {
        // 后台任务随插件停用而结束时发不出去，丢掉即可。
        let _ = jobs.send(ViewJob::WindowClosed { window_id });
    }
    (window_id, end)
}

/// 另开一条到小程序的连接调 `view.watch`，等它的那一行回复。
async fn watch_until_closed(
    socket: PathBuf,
    app: Option<PathBuf>,
    window_id: u32,
    bundle_id: &str,
) -> WatchEnd {
    let client = match HelperClient::connect(socket, app).await {
        Ok(client) => client,
        Err(error) => {
            tracing::info!("picture-in-picture: cannot watch window {window_id}: {error:#}");
            return WatchEnd::Lost;
        }
    };
    let request = json!({ "bundle_id": bundle_id, "window_id": window_id });
    let reply = match client.stream(Method::ViewWatch, request).await {
        Ok(mut stream) => stream.next().await,
        Err(error) => Err(error),
    };
    match reply {
        Ok(Some(line)) => match serde_json::from_value::<ViewStreamLine>(line) {
            Ok(ViewStreamLine::End(_)) => WatchEnd::Closed,
            other => {
                tracing::warn!(
                    "picture-in-picture: unexpected view.watch reply for window {window_id}: {other:?}"
                );
                WatchEnd::Lost
            }
        },
        // 小程序没推结束行就断开：崩溃、闲置退出。
        Ok(None) => WatchEnd::Lost,
        Err(error) => {
            tracing::info!(
                "picture-in-picture: watching window {window_id} failed: {}",
                error
                    .code
                    .map_or(error.message.as_str(), |code| code.as_str())
            );
            WatchEnd::Lost
        }
    }
}

impl ComputerUse {
    /// 处理队列里的一件事。
    async fn handle_view_job(&self, job: ViewJob) {
        match job {
            ViewJob::AfterCall(call) => self.view_after_call(call).await,
            ViewJob::TurnEnded {
                session_id,
                turn,
                reason,
            } => {
                self.view_turn_ended(&session_id, turn, reason.as_deref())
                    .await
            }
            ViewJob::TurnStopped { session_id, turn } => {
                self.view_turn_stopped(&session_id, turn).await
            }
            ViewJob::WindowClosed { window_id } => self.view_window_closed(window_id).await,
            ViewJob::HideCursor => {
                // 关掉开关：不管插件记着什么，都让小程序全部收一次（宁可多发一次）。
                self.views.cursors.lock().unwrap().clear();
                self.hide_real_cursor(None).await;
            }
        }
    }

    /// 对一次该盯的窗口（见模块文档「盯窗口」）：卡片已经退场的那一路中止（连接随之关掉、小程序停止盯），
    /// 板上有、还没在盯的窗口各开一路；记下最早一张完成态卡片满 30 秒的时刻，到点再对一次。
    async fn sync_watches(&self, watches: &mut Watches) {
        let now = self.views.monotonic_ms();
        let (wanted, next_expiry) = {
            let mut board = self.views.board.lock().unwrap();
            (board.watched(now), board.next_expiry())
        };
        watches.expiry = next_expiry.map(|at_ms| {
            tokio::time::Instant::from_std(self.views.clock) + Duration::from_millis(at_ms)
        });
        watches.running.retain(|window_id, handle| {
            let keep = wanted.iter().any(|(wanted, _)| wanted == window_id);
            if !keep {
                handle.abort();
            }
            keep
        });
        let missing: Vec<(u32, String)> = wanted
            .into_iter()
            .filter(|(window_id, _)| !watches.running.contains_key(window_id))
            .collect();
        let Some(socket) = &self.socket else {
            return;
        };
        if missing.is_empty() {
            return;
        }
        let app = self.launcher.app().await;
        for (window_id, bundle_id) in missing {
            let handle = watches.tasks.spawn(watch_window(
                socket.clone(),
                app.clone(),
                window_id,
                bundle_id,
                self.views.jobs.clone(),
            ));
            watches.running.insert(window_id, handle);
        }
    }

    /// 一次要取占用、落在窗口上的工具调用结束之后：调用成功、落在一个窗口上，查一次这个应用此刻的窗口；窗口还开着
    /// 就出卡片或更新它（带图标、尺寸、落点），这次有落点、开关开着就把光标挪过去。
    ///
    /// 只查这次落到的应用，板上别的卡片关没关交给盯窗口（见模块文档）。这一次省不掉：这一步可能把它自己落到的窗口
    /// 关掉了（点了「关闭」「取消」），不能再给它出卡片、挪光标；光标比例也要按窗口此刻的尺寸（单位点）算。
    async fn view_after_call(&self, call: AfterCall) {
        // 「停止使用」（或被别的对话回收）之后才排到的调用（停止前已做完，结果入队晚于停止）：卡片由 `touch` 挡住，屏幕光标也不能再显示，
        // 否则会一直留到轮末。要在 `touch` 之前读：新一轮的操作会清掉停止记录。
        let stopped = self
            .views
            .board
            .lock()
            .unwrap()
            .stopped_turn(&call.session_id)
            .is_some_and(|turn| call.turn <= turn);
        let Some(window_id) = call.window_id.filter(|_| call.succeeded) else {
            return;
        };
        let size = match self.view_windows(&call.bundle_id).await {
            WindowsCheck::Open(windows) => {
                match windows.iter().find(|(open, _)| *open == window_id) {
                    Some((_, size)) => Some(*size),
                    None => return,
                }
            }
            WindowsCheck::Gone => return,
            // 查不到算开着（宁可多留一张卡片）；尺寸沿用卡片已有的。
            WindowsCheck::Unknown => None,
        };
        let icon = self.view_icon(&call.bundle_id).await;
        let label = self.app_name(&call.bundle_id);
        self.views.board.lock().unwrap().touch(Touch {
            session_id: call.session_id.clone(),
            turn: call.turn,
            window_id,
            bundle_id: call.bundle_id.clone(),
            label,
            icon,
            size,
            landing: call.landing,
            click: call.click,
            at_ms: call.at_ms,
        });
        if !stopped && let Some((x, y)) = call.landing {
            self.show_real_cursor(&call.session_id, call.turn, window_id, x, y, call.click)
                .await;
        }
        self.views.notify([call.session_id]);
    }

    /// 本轮结束：按结束原因处理这一轮的卡片——以完成结束的标成完成，其余立刻去掉（规则在 [`ViewBoard::turn_ended`]）；
    /// 不论哪种原因，这个会话的光标属于这一轮或更早就只收它的，别的会话的光标不动。关掉的窗口已经由盯窗口让卡片退场，
    /// 这里不再核对。
    async fn view_turn_ended(&self, session_id: &str, turn: u64, reason: Option<&str>) {
        let now = self.views.monotonic_ms();
        self.views
            .board
            .lock()
            .unwrap()
            .turn_ended(session_id, turn, reason, now);
        let owned = self
            .views
            .cursors
            .lock()
            .unwrap()
            .turn_over(session_id, turn);
        if owned {
            self.hide_real_cursor(Some(session_id)).await;
        }
        self.views.notify([session_id.to_string()]);
    }

    /// 「停止使用」或回收（见 [`ViewJob::TurnStopped`]）：这一轮的卡片立刻退场、不经过完成态（托盘停止后这一轮多半
    /// 以完成结束，不该打对勾；回收的已停止一轮以中止结束，本就不打对勾；没写下 `turn/end` 的一轮之后不会再有
    /// `turn/end` 来收尾），这个会话的光标
    /// 若属于这一轮就只收它的。排在这一轮已入队的动作之后处理，所以停止前已经完成的动作不会在它之后再把卡片带回来；
    /// 停止之后才回来的在途调用由 [`ViewBoard::turn_stopped`] 记下的轮次挡住。
    async fn view_turn_stopped(&self, session_id: &str, turn: u64) {
        self.views
            .board
            .lock()
            .unwrap()
            .turn_stopped(session_id, turn);
        let owned = self
            .views
            .cursors
            .lock()
            .unwrap()
            .turn_over(session_id, turn);
        if owned {
            self.hide_real_cursor(Some(session_id)).await;
        }
        self.views.notify([session_id.to_string()]);
    }

    /// 盯窗口推来结束行：窗口关掉了，它的卡片在所有会话里立刻退场；停在它上面的光标只收那个会话的。
    async fn view_window_closed(&self, window_id: u32) {
        let affected = self.views.board.lock().unwrap().window_closed(window_id);
        let owners = self.views.cursors.lock().unwrap().window_closed(window_id);
        for session_id in &owners {
            self.hide_real_cursor(Some(session_id.as_str())).await;
        }
        self.views.notify(affected);
    }

    /// 查一个应用此刻的窗口（`app.windows`）。查不到时只记警告，不进模型的结果。
    async fn view_windows(&self, bundle_id: &str) -> WindowsCheck {
        match self
            .call_reconnecting(
                Method::AppWindows,
                json!({ "bundle_id": bundle_id }),
                None,
                None,
            )
            .await
        {
            Ok(value) => match serde_json::from_value::<AppWindowsResult>(value) {
                Ok(list) => WindowsCheck::Open(
                    list.windows
                        .iter()
                        .map(|window| (window.window_id, (window.frame.width, window.frame.height)))
                        .collect(),
                ),
                Err(error) => {
                    tracing::warn!("picture-in-picture: app.windows reply is malformed: {error}");
                    WindowsCheck::Unknown
                }
            },
            Err(CallFailure::Helper(error)) if error.code == Some(ErrorCode::AppNotFound) => {
                WindowsCheck::Gone
            }
            Err(error) => {
                tracing::warn!(
                    "picture-in-picture: checking the windows of {bundle_id} failed: {}",
                    failure_label(&error)
                );
                WindowsCheck::Unknown
            }
        }
    }

    /// 应用图标：先看缓存；没取过就向小程序要一次。小程序明确答复（有图标或没有这个应用）后记下，
    /// 连不上、超时这类不记，下次再要。
    async fn view_icon(&self, bundle_id: &str) -> Option<String> {
        let key = bundle_id.to_ascii_lowercase();
        if let Some(cached) = self.views.icons.lock().unwrap().get(&key) {
            return cached.clone();
        }
        let icon = match self
            .call_reconnecting(
                Method::AppIcon,
                json!({ "bundle_id": bundle_id }),
                None,
                None,
            )
            .await
        {
            Ok(value) => match serde_json::from_value::<AppIconResult>(value) {
                Ok(result) => Some(Some(icon_data_url(&result.png))),
                Err(error) => {
                    tracing::warn!("picture-in-picture: app.icon reply is malformed: {error}");
                    Some(None)
                }
            },
            Err(CallFailure::Helper(error)) if error.code.is_some() => Some(None),
            Err(error) => {
                tracing::warn!(
                    "picture-in-picture: the icon of {bundle_id} is unavailable: {}",
                    failure_label(&error)
                );
                None
            }
        };
        match icon {
            Some(icon) => {
                self.views.icons.lock().unwrap().insert(key, icon.clone());
                icon
            }
            None => None,
        }
    }

    /// 把这个会话在真实屏幕上的光标挪到这个窗口的落点（开关关着就不发）。
    async fn show_real_cursor(
        &self,
        session_id: &str,
        turn: u64,
        window_id: u32,
        x: f64,
        y: f64,
        pulse: bool,
    ) {
        if !self.views.setting.show_cursor() {
            return;
        }
        let params = json!({ "window_id": window_id, "x": x, "y": y, "pulse": pulse });
        let caller = cursor_caller(session_id);
        match self
            .call_reconnecting(Method::CursorShow, params, None, Some(&caller))
            .await
        {
            Ok(_) => {
                // 同一窗口上别的会话的光标小程序已经收掉，这里只跟着去掉它们的记录，不再发隐藏。
                self.views
                    .cursors
                    .lock()
                    .unwrap()
                    .showed(session_id, turn, window_id);
            }
            Err(error) => tracing::warn!(
                "picture-in-picture: cursor.show failed: {}",
                failure_label(&error)
            ),
        }
    }

    /// 收光标：给了会话就发带它 `caller` 的 `cursor.hide`，只收它的；`None` 发 `all`，小程序收掉全部光标。
    pub(crate) async fn hide_real_cursor(&self, session_id: Option<&str>) {
        let caller = session_id.map(cursor_caller);
        let params = json!({ "all": session_id.is_none() });
        if let Err(error) = self
            .call_reconnecting(Method::CursorHide, params, None, caller.as_ref())
            .await
        {
            tracing::warn!(
                "picture-in-picture: cursor.hide failed: {}",
                failure_label(&error)
            );
        }
    }

    /// `ftaiComputerUse.focusWindow`：只认这个会话卡片里的窗口（否则 `unknown_window`），经小程序 `app.focus`
    /// 把应用连同窗口切到前台。
    ///
    /// 按此刻的卡片认窗口，不等后台任务：界面只对已经推出去的卡片调它，卡片已经在板上；
    /// 后台任务可能正等着小程序的慢回复（一次最多 30 秒），等它会让点卡片迟迟没反应。
    pub(crate) async fn focus_view_window(
        &self,
        session_id: &str,
        window_id: u32,
    ) -> Result<Value, RemoteError> {
        let bundle_id = self
            .views
            .bundle_of(session_id, window_id)
            .ok_or_else(unknown_window)?;
        let params = json!({ "bundle_id": bundle_id, "window_id": window_id });
        match self
            .call_reconnecting(Method::AppFocus, params, None, None)
            .await
        {
            Ok(_) => Ok(Value::Null),
            Err(CallFailure::Helper(error)) => Err(match error.code {
                Some(code) => RemoteError::new(code.as_str(), error.message),
                None => RemoteError::internal(error.message),
            }),
            Err(error) => Err(RemoteError::internal(failure_label(&error))),
        }
    }

    /// `ftaiComputerUse.setCursorSetting`：写开关；关掉时让已显示的光标立刻隐藏。写不进去以 `setting_not_saved` 失败。
    pub(crate) fn set_cursor_setting(&self, show: bool) -> Result<CursorSetting, RemoteError> {
        self.views.setting.set_show_cursor(show).map_err(|error| {
            tracing::warn!("saving the computer-use cursor setting failed: {error:#}");
            RemoteError::new("setting_not_saved", "the cursor setting could not be saved")
        })?;
        if !show {
            self.views.enqueue(ViewJob::HideCursor);
        }
        Ok(CursorSetting { show_cursor: show })
    }
}

/// 光标请求的 `caller`：只说是哪个会话的光标。光标只画在屏幕上、不碰应用，不带别的对话占着的窗口。
fn cursor_caller(session_id: &str) -> Caller {
    Caller {
        conversation: session_id.to_string(),
        others: Vec::new(),
    }
}

fn unknown_window() -> RemoteError {
    RemoteError::new(
        "unknown_window",
        "the window is not on a card of this conversation",
    )
}

fn view_unavailable(message: impl Into<String>) -> RemoteError {
    RemoteError::new("view_unavailable", message)
}

/// 日志里的失败说明（不含界面文字）。
fn failure_label(error: &CallFailure) -> String {
    match error {
        // 最小化只改了给模型的提示，日志里仍按小程序原来的错误码记。
        CallFailure::Helper(error) | CallFailure::WindowMinimized { error, .. } => match error.code
        {
            Some(code) => code.as_str().to_string(),
            None => error.message.clone(),
        },
        CallFailure::Unanswered(_, message) => message.clone(),
        CallFailure::Stopped => "stopped".to_string(),
        CallFailure::UserChanged(_) => "user_changed".to_string(),
        CallFailure::UserStillInteracting(_) | CallFailure::MenuStillOpen(_) => {
            "user_interacting".to_string()
        }
        CallFailure::ConversationChanged(_) => "conversation_changed".to_string(),
        CallFailure::WindowBusy(..) => "window_busy".to_string(),
    }
}

/// `ftaiComputerUse.views`：先推这个会话当前的整组卡片，之后卡片变了就整组推（与上一份相同不推）。
///
/// 写成自由函数、只拿插件的弱引用：流跟着界面的订阅走，不该拖住插件的停用；插件没了，流在下一次等通知时结束。
pub(crate) fn views_stream(
    service: Weak<ComputerUse>,
    session_id: String,
) -> impl Stream<Item = Result<Vec<ViewCard>, RemoteError>> + Send + 'static {
    // 先订阅再读第一份：读与订阅之间的变化也会触发一次重算，不会漏推。
    let changes = service
        .upgrade()
        .map(|service| service.views.changes.subscribe());
    futures::stream::unfold(
        (service, changes, None::<Vec<ViewCard>>),
        move |(service, changes, sent)| {
            let session_id = session_id.clone();
            async move {
                let mut changes = changes?;
                loop {
                    if sent.is_some() && !next_change(&mut changes, &session_id).await {
                        return None;
                    }
                    let current = service.upgrade()?.views.cards(&session_id);
                    // 第一份（`sent` 为空）一定推；之后只推与上一份不同的。
                    if sent.as_ref() != Some(&current) {
                        return Some((
                            Ok(current.clone()),
                            (service, Some(changes), Some(current)),
                        ));
                    }
                }
            }
        },
    )
}

/// 等这个会话的下一次卡片变化。积压丢了几条（`Lagged`）时说不准有没有这个会话的，按变了处理；插件已停
/// （发送端没了）时返回 false。
async fn next_change(changes: &mut broadcast::Receiver<String>, session_id: &str) -> bool {
    loop {
        match changes.recv().await {
            Ok(changed) if changed == session_id => return true,
            Ok(_) => {}
            Err(broadcast::error::RecvError::Lagged(_)) => return true,
            Err(broadcast::error::RecvError::Closed) => return false,
        }
    }
}

/// `ftaiComputerUse.frames` 的流的状态。
enum Frames {
    Start(Weak<ComputerUse>, FramesParams),
    Streaming(Weak<ComputerUse>, HelperStream, u32),
    Done,
}

/// `ftaiComputerUse.frames`：另开一条到小程序的连接调 `view.stream`，把配置与帧原样转成 [`FrameItem`]。
///
/// - 不是这个会话卡片里的窗口：以 `unknown_window` 结束，不碰小程序（界面不能让宿主给任意窗口取流）；
/// - 取流失败（小程序回错误）、小程序没推结束行就断开（崩溃、闲置退出）：以 `view_unavailable` 结束；
/// - 推来结束行（窗口关掉）：流正常结束（卡片由盯窗口让它退场）；
/// - 推来新的解码配置（窗口改尺寸）：原样转给界面，卡片的宽高比跟着变；
/// - 界面取消订阅：流被丢弃，连接随之关掉，小程序停止取流。
pub(crate) fn frames_stream(
    service: Weak<ComputerUse>,
    params: FramesParams,
) -> impl Stream<Item = Result<FrameItem, RemoteError>> + Send + 'static {
    futures::stream::unfold(Frames::Start(service, params), |state| async move {
        match state {
            Frames::Done => None,
            Frames::Start(service, params) => {
                let shared = service.upgrade()?;
                // 按此刻的卡片认窗口，不等后台任务（同 `focus_view_window`）。
                if shared
                    .views
                    .bundle_of(&params.session_id, params.window_id)
                    .is_none()
                {
                    return Some((Err(unknown_window()), Frames::Done));
                }
                let stream = match shared.open_view_stream(&params).await {
                    Ok(stream) => stream,
                    Err(error) => return Some((Err(error), Frames::Done)),
                };
                drop(shared);
                next_frame(service, stream, params.window_id).await
            }
            Frames::Streaming(service, stream, window_id) => {
                next_frame(service, stream, window_id).await
            }
        }
    })
}

/// 读下一行，换成一条推送（或结束这一路）。
async fn next_frame(
    service: Weak<ComputerUse>,
    mut stream: HelperStream,
    window_id: u32,
) -> Option<(Result<FrameItem, RemoteError>, Frames)> {
    loop {
        let line = match stream.next().await {
            Ok(Some(line)) => line,
            Ok(None) => {
                return Some((
                    Err(view_unavailable(
                        "the computer-use helper closed the view stream",
                    )),
                    Frames::Done,
                ));
            }
            Err(error) => {
                tracing::info!(
                    "picture-in-picture: the view stream of window {window_id} failed: {}",
                    error
                        .code
                        .map_or(error.message.as_str(), |code| code.as_str())
                );
                return Some((Err(view_unavailable(error.message)), Frames::Done));
            }
        };
        let line = match serde_json::from_value::<ViewStreamLine>(line) {
            Ok(line) => line,
            Err(error) => {
                tracing::warn!("picture-in-picture: a view stream line is malformed: {error}");
                continue;
            }
        };
        match line {
            ViewStreamLine::Config(config) => {
                if let Some(service) = service.upgrade() {
                    // 解码配置是取流画面的像素尺寸：只换宽高比，按点记的窗口尺寸不动。
                    let affected = service.views.board.lock().unwrap().reshaped(
                        window_id,
                        (f64::from(config.width), f64::from(config.height)),
                    );
                    service.views.notify(affected);
                }
                let item = FrameItem::Config {
                    codec: config.codec,
                    width: config.width,
                    height: config.height,
                    description: config.description,
                };
                return Some((Ok(item), Frames::Streaming(service, stream, window_id)));
            }
            ViewStreamLine::Frame(frame) => {
                let item = FrameItem::Frame {
                    data: frame.data,
                    key: frame.key,
                    ts: frame.ts,
                };
                return Some((Ok(item), Frames::Streaming(service, stream, window_id)));
            }
            // 窗口关掉了：这一路正常结束。卡片退场由盯窗口那一路报（见模块文档「盯窗口」），这里不重复。
            ViewStreamLine::End(_) => return None,
        }
    }
}

impl ComputerUse {
    /// 为 `frames` 另开一条到小程序的连接（必要时先拉起小程序）。
    async fn open_view_stream(&self, params: &FramesParams) -> Result<HelperStream, RemoteError> {
        let Some(socket) = &self.socket else {
            return Err(view_unavailable(
                "computer use is not supported on this system",
            ));
        };
        let client = HelperClient::connect(socket.clone(), self.launcher.app().await)
            .await
            .map_err(|error| view_unavailable(format!("{error:#}")))?;
        let request = json!({
            "window_id": params.window_id,
            "max_edge": params.max_edge,
            "fps": params.fps,
        });
        client
            .stream(Method::ViewStream, request)
            .await
            .map_err(|error| view_unavailable(error.message))
    }
}
