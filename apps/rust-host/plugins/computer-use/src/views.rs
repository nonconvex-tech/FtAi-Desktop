//! 画中画：电脑操控这一路给界面的三个远程方法的边界类型，与卡片的状态机。
//!
//! - `ftaiComputerUse.views`（推送，参数 [`ViewsParams`]）：这个会话的卡片（[`ViewCard`]），有增减或字段变化时整组推一次；
//! - `ftaiComputerUse.frames`（推送，参数 [`FramesParams`]）：第一条是解码配置，之后每条一帧（[`FrameItem`]）；
//!   取消订阅就停止取流。窗口关掉时流正常结束（卡片由盯窗口从 `views` 里撤掉）；取流失败时以错误码 `view_unavailable` 结束；
//!   不是这个会话本轮卡片里的窗口，以错误码 `unknown_window` 拒绝；
//! - `ftaiComputerUse.focusWindow`（调用，参数 [`FocusWindowParams`]）：把那个应用连同窗口切到前台（小程序 `app.focus`）。
//!   不是这个会话卡片里的窗口，以 `unknown_window` 拒绝。
//!
//! 三个方法都不对远程控制的控制端放开。界面一半用的类型由 `tests/typescript.rs` 生成到
//! `packages/plugins/computer-use/src/client/host-types.ts`。
//!
//! 卡片的规则：每个被本轮操作过的窗口一张，在本轮第一次操作这个窗口时出现（只读的动作
//! 也算）；光标位置是画面内的比例（0～1），由动作落点换算，**第一次带落点的动作（点击、悬停、拖拽、滚动）之前为 null**，
//! 没有落点的动作（读状态、打字、按键、设值、菜单、显式执行动作）不让它出现也不移动它；点击时 `pulse` 加 1，本轮结束为
//! null；本轮以完成结束（`turn/end` 的 `reason.kind` 原样是 `completed`）时这一轮的卡片都变 `done`，以别的原因结束
//! （输出到上限、停止、中断、被拦下、出错，以及缺失或认不出的值）时这一轮的卡片立刻消失、不经过 `done`（照 Codex）；
//! 窗口关掉它的卡片立刻消失（不经过 `done`），其他卡片不受影响。
//!
//! 窗口关掉只有一条路：板上每张卡片的窗口都由小程序盯着（`view.watch`），关掉的当下插件调 [`ViewBoard::window_closed`]，
//! 不论卡片在不在最前、有没有在取流、是不是完成态。插件只在动作之后查一次这次落到的应用的窗口，决定给不给它出卡片
//! （这一步可能把它自己落到的窗口关掉了）、按窗口尺寸算光标比例，不按卡片涉及的应用逐个核对。
//!
//! 完成态卡片：退场之前一直能点、能切前台，插件保留 [`DONE_LINGER_MS`]（同核心的退场计时），新一轮开始
//! 也不提前失效；新一轮不是以完成结束时同样留着，除非新一轮又操作了它的窗口（那张卡片已归新一轮，随新一轮去掉）。
//!
//! 应用图标：插件每个应用只向小程序要一次 `app.icon`，缓存起来，放进卡片的 `icon`（[`icon_data_url`]）；
//! 取不到时卡片没有 `icon`，照常出现。

use std::collections::HashMap;

use serde::{Deserialize, Serialize};
use ts_rs::TS;

/// 卡片上的光标：画面内的比例（0～1），`pulse` 每点击一次加 1。
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(rename = "ComputerUseViewCursor")]
pub struct ViewCursor {
    pub x: f64,
    pub y: f64,
    pub pulse: u32,
}

/// 一张卡片：一个被本轮操作过的窗口。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(rename = "ComputerUseViewCard")]
pub struct ViewCard {
    /// 窗口号；界面一半拿它当卡片 id（转成字符串）。
    pub window_id: u32,
    /// 应用的包名（切到前台时用）。
    pub bundle_id: String,
    /// 悬停时显示的应用名；没有已知的名字时是包名。
    pub label: String,
    /// 应用图标的地址；取不到时没有这个字段。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub icon: Option<String>,
    /// 画面宽高比（宽/高），按窗口的尺寸算；未知时为 null。
    pub aspect: Option<f64>,
    /// 最近一次被操作的时刻（Unix 毫秒）。
    #[ts(type = "number")]
    pub active_at: u64,
    /// 本轮以完成结束（完成态）。以别的原因结束的一轮不经过完成态，卡片直接从整组里消失。
    pub done: bool,
    /// 光标位置；本轮还没有带落点的动作、或已是完成态时为 null。
    pub cursor: Option<ViewCursor>,
}

/// `ftaiComputerUse.views` 的参数。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(rename = "ComputerUseViewsParams")]
pub struct ViewsParams {
    pub session_id: String,
}

/// `ftaiComputerUse.frames` 的参数。界面一半按卡片实际显示的像素给 `maxEdge`（量不到时 800），`fps: 30`；
/// 小程序把长边夹到协议上限（`VIEW_STREAM_MAX_EDGE`，1600），帧率夹到 30。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(rename = "ComputerUseFramesParams")]
pub struct FramesParams {
    pub session_id: String,
    pub window_id: u32,
    pub max_edge: u32,
    pub fps: u32,
}

/// `ftaiComputerUse.frames` 推的一条：第一条是解码配置，之后每条一帧（H.264，base64）。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(tag = "kind", rename_all = "camelCase")]
#[ts(rename = "ComputerUseFrameItem")]
pub enum FrameItem {
    /// 解码配置：配置 WebCodecs `VideoDecoder` 用。窗口尺寸变了可以再来一条。
    Config {
        /// 编解码器字符串，如 `avc1.640032`。
        codec: String,
        /// 编码后的像素宽高。
        width: u32,
        height: u32,
        /// avcC 解码器配置记录，base64；帧是 Annex B 格式时没有。
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        description: Option<String>,
    },
    /// 一帧。
    Frame {
        /// H.264 数据，base64。
        data: String,
        /// 是不是关键帧。
        key: bool,
        /// 时间戳，微秒。
        #[ts(type = "number")]
        ts: u64,
    },
}

/// `ftaiComputerUse.focusWindow` 的参数。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(rename = "ComputerUseFocusWindowParams")]
pub struct FocusWindowParams {
    pub session_id: String,
    pub window_id: u32,
}

/// 一次工具调用落到的窗口（喂给 [`ViewBoard::touch`]）。
#[derive(Debug, Clone, PartialEq)]
pub struct Touch {
    pub session_id: String,
    /// 本轮的轮次（会话事件里最近一次 `turn/start` 的编号）。
    pub turn: u64,
    pub window_id: u32,
    pub bundle_id: String,
    /// 应用名；不知道时为包名。
    pub label: String,
    pub icon: Option<String>,
    /// 窗口的尺寸（单位点）；不知道时为 `None`。
    pub size: Option<(f64, f64)>,
    /// 动作落点（窗口内坐标，单位点，来自小程序动作回报的 `landing`）；没有落点的动作为 `None`。
    pub landing: Option<(f64, f64)>,
    /// 这一次是点击：卡片光标的 `pulse` 加 1。
    pub click: bool,
    /// 这一次操作的时刻（Unix 毫秒）。
    pub at_ms: u64,
}

/// 各会话本轮的卡片。插件只有一份，所有会话共用；只在插件的锁里改。
///
/// 时刻有两种钟：`Touch.at_ms` 是墙钟（Unix 毫秒），原样当卡片的 `activeAt` 推给界面，
/// 叠放按它排序；完成态的保留时长（`turn_ended` 的 `at_ms`、`cards` 与 `bundle_of` 的 `now_ms`）由插件用单调
/// 时钟喂，只在这几处互相比较，用户改系统时间不影响 30 秒。
pub struct ViewBoard {
    /// 会话 → 卡片，按第一次出现的先后。
    sessions: HashMap<String, Vec<Card>>,
    /// 会话 → 被「停止使用」（或被别的对话回收）的那一轮：这一轮（及更早的轮次）之后再到的操作不出卡片，直到新的一轮
    /// 操作进来。
    stopped: HashMap<String, u64>,
}

/// 状态机里的一张卡片（比推给界面的 [`ViewCard`] 多记轮次、尺寸、脉冲计数与变成完成态的时刻）。
#[derive(Debug, Clone)]
struct Card {
    window_id: u32,
    bundle_id: String,
    label: String,
    icon: Option<String>,
    /// 窗口尺寸（单位点）：落点换比例用。每次动作之后查到的尺寸；查不到时沿用上一次的。
    size: Option<(f64, f64)>,
    aspect: Option<f64>,
    active_at: u64,
    /// 卡片最近一次被操作所在的轮次。
    turn: u64,
    /// 光标位置（比例）；还没有带落点的动作、或已是完成态为 `None`。
    cursor: Option<(f64, f64)>,
    /// 点击计数：这一轮里每点击一次加 1。
    pulse: u32,
    /// 变成完成态的时刻（单调时钟的毫秒）；没结束为 `None`。
    done_at: Option<u64>,
}

impl Card {
    fn view(&self) -> ViewCard {
        ViewCard {
            window_id: self.window_id,
            bundle_id: self.bundle_id.clone(),
            label: self.label.clone(),
            icon: self.icon.clone(),
            aspect: self.aspect,
            active_at: self.active_at,
            done: self.done_at.is_some(),
            cursor: self.cursor.map(|(x, y)| ViewCursor {
                x,
                y,
                pulse: self.pulse,
            }),
        }
    }

    /// 完成态满了保留时长（含正好等于）：不再返回、不再认。
    fn expired(&self, now_ms: u64) -> bool {
        self.done_at
            .is_some_and(|done_at| now_ms.saturating_sub(done_at) >= DONE_LINGER_MS)
    }

    /// 第 `turn` 轮结束时由它决定去留的卡片：所在的轮次不晚于 `turn`、还没变成完成态。
    ///
    /// 轮次更晚的是新一轮的（迟到的旧轮次结束通知不动它）；已经是完成态的是更早一轮完成的，留到退场时限。
    /// 轮次更早、还没结束的卡片也算进来：同一会话的结束通知按先后分发，到这里时更早那一轮的通知已经处理过，
    /// 不会再有通知来结束它。
    fn ends_with(&self, turn: u64) -> bool {
        self.turn <= turn && self.done_at.is_none()
    }

    /// 回到一轮刚开始的样子：没结束、没有光标、脉冲从头计。
    fn restart(&mut self, turn: u64) {
        self.turn = turn;
        self.done_at = None;
        self.cursor = None;
        self.pulse = 0;
    }
}

impl ViewBoard {
    pub fn new() -> ViewBoard {
        ViewBoard {
            sessions: HashMap::new(),
            stopped: HashMap::new(),
        }
    }

    /// 一次工具调用落到了这个窗口：本轮第一次操作它时出卡片，之后更新时刻、光标与尺寸。
    /// 上一轮已经 `done` 的同一个窗口在新的一轮里再被操作，回到没结束的样子。
    ///
    /// 光标：有落点时按 [`cursor_ratio`] 换成比例；没有落点（读状态、打字、按键、设值、菜单、显式执行动作）时不动——
    /// 还没有光标就仍是 null（照 Codex 实测）。点击时 `pulse` 加 1。
    pub fn touch(&mut self, touch: Touch) {
        // 被「停止使用」（或被回收）的那一轮：停止之后才回来的在途调用不让卡片复活（否则这一轮之后以完成结束时会打上对勾）。
        // 新的一轮操作进来时清掉记录。
        if let Some(&stopped) = self.stopped.get(&touch.session_id) {
            if touch.turn <= stopped {
                return;
            }
            self.stopped.remove(&touch.session_id);
        }
        let cards = self.sessions.entry(touch.session_id.clone()).or_default();
        let index = match cards
            .iter()
            .position(|card| card.window_id == touch.window_id)
        {
            Some(index) => index,
            None => {
                cards.push(Card {
                    window_id: touch.window_id,
                    bundle_id: touch.bundle_id.clone(),
                    label: touch.label.clone(),
                    icon: None,
                    size: None,
                    aspect: None,
                    active_at: touch.at_ms,
                    turn: touch.turn,
                    cursor: None,
                    pulse: 0,
                    done_at: None,
                });
                cards.len() - 1
            }
        };
        let card = &mut cards[index];
        // 上一轮完成的卡片在新一轮又被操作，或者上一轮的结束通知还没到、新一轮已经操作了它：都按新一轮重来。
        // 迟到的旧轮次的调用（轮次更小）不把卡片拉回旧轮次。
        if card.done_at.is_some() || touch.turn > card.turn {
            card.restart(touch.turn.max(card.turn));
        }
        card.bundle_id = touch.bundle_id;
        card.label = touch.label;
        // 图标后到也好、这次没取到也好，都不把已有的图标抹掉。
        if touch.icon.is_some() {
            card.icon = touch.icon;
        }
        if let Some(size) = touch.size {
            card.size = Some(size);
            card.aspect = aspect_of(size);
        }
        card.active_at = touch.at_ms;
        // 光标只跟着带落点的动作走：没有落点的动作（读状态、打字、按键……）不让它出现，也不挪它。
        if let Some(landing) = touch.landing {
            if touch.click {
                card.pulse += 1;
            }
            card.cursor = Some(cursor_ratio(landing, card.size.unwrap_or((0.0, 0.0))));
        }
    }

    /// 这个会话的这一轮结束了。`reason` 是会话事件 `turn/end` 里 `reason.kind` 的原值，没有时为 `None`。
    ///
    /// - `Some("completed")`：这一轮的卡片都变 `done`，光标置为 null，记下变成完成态的时刻 `at_ms`（单调时钟的毫秒）；
    /// - 其余（输出到上限、停止、中断、被拦下、出错，以及缺失或认不出的值）：这一轮的卡片立刻去掉，不经过 `done`（照 Codex）。
    ///
    /// 两种结束都只动这一轮的卡片：上一轮已经完成、还在保留期里的卡片照常留着；迟到的旧轮次（`turn` 小于卡片所在的
    /// 轮次）不动。
    pub fn turn_ended(&mut self, session_id: &str, turn: u64, reason: Option<&str>, at_ms: u64) {
        let Some(cards) = self.sessions.get_mut(session_id) else {
            return;
        };
        // 只认原样的 `completed`：宁可少显示一次对勾，也不在没做完时显示对勾，所以大小写不同、缺失都按没做完处理。
        if reason == Some("completed") {
            // 已经是完成态的保留原来的时刻：30 秒从它第一次变成完成态算起。
            for card in cards.iter_mut().filter(|card| card.ends_with(turn)) {
                card.done_at = Some(at_ms);
                card.cursor = None;
            }
            return;
        }
        cards.retain(|card| !card.ends_with(turn));
        if cards.is_empty() {
            self.sessions.remove(session_id);
        }
    }

    /// 这个会话被「停止使用」停掉（或被别的对话回收）的那一轮（先后停过几轮时取最晚的）；新一轮的操作到来后清掉，没停过为 `None`。
    /// 画中画的后台任务据此不再为已停的那一轮显示屏幕光标：停止之前已经做完、停止之后才排到的调用，卡片由
    /// [`Self::touch`] 挡住，光标要另外挡。
    pub fn stopped_turn(&self, session_id: &str) -> Option<u64> {
        self.stopped.get(session_id).copied()
    }

    /// 「停止使用」（托盘或横幅的停止）：这一轮的电脑操控被停掉、这一轮本身继续，之后多半以「完成」结束。别的对话回收
    /// 已停止的一轮、没写下 `turn/end` 就结束的一轮时也走这里，后者之后不会再有 `turn/end`。
    /// 卡片在停止的那一刻就去掉（范围同 [`Self::turn_ended`] 不是完成的那一路：只动这一轮的，上一轮完成的留着），
    /// 并记下这一轮：之后同一轮再到的操作不出卡片，轮末也就没有卡片可以打对勾。
    pub fn turn_stopped(&mut self, session_id: &str, turn: u64) {
        let stopped = self.stopped.entry(session_id.to_string()).or_insert(turn);
        *stopped = (*stopped).max(turn);
        let Some(cards) = self.sessions.get_mut(session_id) else {
            return;
        };
        cards.retain(|card| !card.ends_with(turn));
        if cards.is_empty() {
            self.sessions.remove(session_id);
        }
    }

    /// 窗口关掉了：它的卡片立刻消失（所有会话里），不经过 `done`。返回受影响的会话，调用方给它们重推。
    pub fn window_closed(&mut self, window_id: u32) -> Vec<String> {
        let mut affected = Vec::new();
        for (session_id, cards) in &mut self.sessions {
            let before = cards.len();
            cards.retain(|card| card.window_id != window_id);
            if cards.len() != before {
                affected.push(session_id.clone());
            }
        }
        self.sessions.retain(|_, cards| !cards.is_empty());
        affected.sort();
        affected
    }

    /// 此刻（`now_ms`）这个会话的卡片，按第一次出现的先后。
    ///
    /// 完成态满 [`DONE_LINGER_MS`]（含正好等于）的卡片不再返回，顺手从记录里去掉：不加计时器，插件每次算推送时
    /// 调它就清掉过期的，之后这个会话的推送不再带它。还在保留时长以内的完成态卡片照常返回；新一轮重新操作过的同一窗口
    /// 不是完成态，照常返回。
    pub fn cards(&mut self, session_id: &str, now_ms: u64) -> Vec<ViewCard> {
        let Some(cards) = self.sessions.get_mut(session_id) else {
            return Vec::new();
        };
        cards.retain(|card| !card.expired(now_ms));
        let views = cards.iter().map(Card::view).collect();
        if cards.is_empty() {
            self.sessions.remove(session_id);
        }
        views
    }

    /// 此刻（`now_ms`，插件的单调时钟，毫秒）这个会话卡片里这个窗口属于哪个应用；不在卡片里为 `None`（`frames`、`focusWindow`
    /// 据此拒绝，回 `unknown_window`）。
    ///
    /// 完成态的卡片在退场之前一直认（与内置浏览器一致）：变成完成态起 [`DONE_LINGER_MS`] 以内都认，
    /// 新一轮开始也不提前失效；满了（含正好等于）就不认。窗口已经关掉的卡片已被去掉，同样不认。
    pub fn bundle_of(&self, session_id: &str, window_id: u32, now_ms: u64) -> Option<String> {
        self.sessions
            .get(session_id)?
            .iter()
            .find(|card| card.window_id == window_id && !card.expired(now_ms))
            .map(|card| card.bundle_id.clone())
    }

    /// 此刻（`now_ms`）该盯着的窗口：所有会话里还在板上的卡片的（窗口号, 包名），同一个窗口只算一次，按窗口号排
    /// （插件为每个窗口盯一路 `view.watch`）。同一个窗口在几个会话里都有卡片时，包名取会话 id 排在
    /// 前面的那张。完成态满 [`DONE_LINGER_MS`] 的不算，顺手从记录里去掉（同 [`ViewBoard::cards`]，界面那边按同一个时长
    /// 自己让它退场，这里不另推）。
    pub fn watched(&mut self, now_ms: u64) -> Vec<(u32, String)> {
        for cards in self.sessions.values_mut() {
            cards.retain(|card| !card.expired(now_ms));
        }
        self.sessions.retain(|_, cards| !cards.is_empty());
        let mut sessions: Vec<&String> = self.sessions.keys().collect();
        sessions.sort();
        let mut watched: Vec<(u32, String)> = Vec::new();
        for card in sessions
            .into_iter()
            .flat_map(|session| &self.sessions[session])
        {
            if !watched
                .iter()
                .any(|(window_id, _)| *window_id == card.window_id)
            {
                watched.push((card.window_id, card.bundle_id.clone()));
            }
        }
        watched.sort_by_key(|(window_id, _)| *window_id);
        watched
    }

    /// 最早一张完成态卡片满 [`DONE_LINGER_MS`] 的时刻（单调时钟的毫秒）；没有完成态卡片为 `None`。插件到点再对一次
    /// 该盯的窗口，过期的卡片不再盯。
    pub fn next_expiry(&self) -> Option<u64> {
        self.sessions
            .values()
            .flatten()
            .filter_map(|card| card.done_at)
            .min()
            .map(|done_at| done_at.saturating_add(DONE_LINGER_MS))
    }

    /// 帧推送里新的解码配置（取流画面的像素尺寸）：只更新卡片的宽高比，不动按点记的窗口尺寸。
    /// 取流按显示像素缩放，像素与点不是同一个单位；写进 `size` 的话，之后查窗口失败、没有新的点尺寸时，
    /// 光标比例会拿动作的落点（点）去除像素尺寸，偏到窗口左上方。返回宽高比真的变了的会话（去重）。
    pub fn reshaped(&mut self, window_id: u32, pixels: (f64, f64)) -> Vec<String> {
        let aspect = aspect_of(pixels);
        let mut affected = Vec::new();
        for (session_id, cards) in &mut self.sessions {
            for card in cards.iter_mut().filter(|card| card.window_id == window_id) {
                if card.aspect != aspect {
                    card.aspect = aspect;
                    affected.push(session_id.clone());
                }
            }
        }
        affected.sort();
        affected.dedup();
        affected
    }
}

/// 完成态卡片保留多久（毫秒）：与画中画核心的退场计时 `AGENT_VIEW_DONE_LINGER_MS` 同值。
pub const DONE_LINGER_MS: u64 = 30_000;

/// 小程序 `app.icon` 回的 PNG（base64）换成卡片的 `icon`：`data:image/png;base64,` 开头的地址。
pub fn icon_data_url(png_base64: &str) -> String {
    format!("data:image/png;base64,{png_base64}")
}

impl Default for ViewBoard {
    fn default() -> Self {
        ViewBoard::new()
    }
}

/// 窗口内的落点换成画面里的比例（0～1）：除以窗口的宽高，越界的夹进 0～1。宽或高不大于 0 时取 0.5。
pub fn cursor_ratio(landing: (f64, f64), size: (f64, f64)) -> (f64, f64) {
    let (width, height) = size;
    if width <= 0.0 || height <= 0.0 {
        return (0.5, 0.5);
    }
    (
        (landing.0 / width).clamp(0.0, 1.0),
        (landing.1 / height).clamp(0.0, 1.0),
    )
}

/// 窗口尺寸的宽高比（宽/高）；宽或高不大于 0 时为 `None`。
pub fn aspect_of(size: (f64, f64)) -> Option<f64> {
    let (width, height) = size;
    (width > 0.0 && height > 0.0).then(|| width / height)
}
