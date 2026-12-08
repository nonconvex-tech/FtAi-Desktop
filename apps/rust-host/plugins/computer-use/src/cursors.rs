//! 真实屏幕上的光标归谁：每个会话最多一个光标，记它属于哪一轮、停在哪个窗口。
//!
//! 一个窗口上只留一个光标；轮末、托盘停止（含别的对话回收那一轮）只收这个会话不晚于那一轮的光标，
//! 窗口关掉收停在它上面的，关开关、插件停用全部收。这里只做记账，发显示、隐藏请求由调用方按返回值去做。

use std::collections::HashMap;

/// 会话 → (轮次, 窗口)。
#[derive(Debug, Default)]
pub struct CursorOwners {
    by_session: HashMap<String, (u64, u32)>,
}

impl CursorOwners {
    pub fn new() -> Self {
        Self::default()
    }

    /// 显示成功后记下；返回同一窗口上被替掉的会话。
    ///
    /// 小程序显示时已经收掉了同一窗口上别的会话的光标，被替掉的会话这里只去掉记录：之后它的轮末不用再发隐藏。
    /// 同一个会话换窗口只留一条，跟着新窗口走。
    pub fn showed(&mut self, session_id: &str, turn: u64, window_id: u32) -> Vec<String> {
        let mut replaced = Vec::new();
        self.by_session.retain(|session, (_, window)| {
            let keep = *window != window_id || session == session_id;
            if !keep {
                replaced.push(session.clone());
            }
            keep
        });
        self.by_session
            .insert(session_id.to_string(), (turn, window_id));
        replaced
    }

    /// 轮末或停止：这个会话的光标属于不晚于 `turn` 的轮次就去掉，返回要不要发隐藏。
    ///
    /// 光标已经是更晚一轮的就留着（轮末的通知晚到，这个会话的下一轮已经显示过光标）：收掉的会是新一轮的光标。
    pub fn turn_over(&mut self, session_id: &str, turn: u64) -> bool {
        let ended = self
            .by_session
            .get(session_id)
            .is_some_and(|(owner_turn, _)| *owner_turn <= turn);
        if ended {
            self.by_session.remove(session_id);
        }
        ended
    }

    /// 窗口关掉：去掉停在它上面的，返回这些会话。
    pub fn window_closed(&mut self, window_id: u32) -> Vec<String> {
        let mut closed = Vec::new();
        self.by_session.retain(|session, (_, window)| {
            let keep = *window != window_id;
            if !keep {
                closed.push(session.clone());
            }
            keep
        });
        closed
    }

    /// 关开关、插件停用：清空，返回原来有没有。
    pub fn clear(&mut self) -> bool {
        let had = !self.by_session.is_empty();
        self.by_session.clear();
        had
    }
}
