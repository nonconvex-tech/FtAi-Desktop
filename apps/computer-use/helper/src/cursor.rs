//! 真实屏幕上的光标按对话记账。与平台无关。
//!
//! 每个对话最多一个光标，停在它最近一次带落点的动作所在的窗口上；一个窗口上只留一个光标。
//! 这里只管「哪个对话的光标是几号、停在哪个窗口」，平台层只认编号（[`CursorSlot`]），不认对话。

use crate::conversation::Conversation;
use std::collections::HashMap;

/// 光标编号：小程序给每个对话的光标发一个。平台层只认编号，不认对话。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub struct CursorSlot(pub u64);

/// 对话 → (光标编号, 目标窗口)。
///
/// `Debug` 只写出对话是不是匿名的（见 [`Conversation`]），对话 id 不会顺着它进日志。
#[derive(Debug, Default)]
pub struct Cursors {
    by_conversation: HashMap<Conversation, (CursorSlot, u32)>,
    /// 下一个要发的编号。只增不减：收回的编号不再发，平台层收旧光标与建新光标就不会认错窗口。
    next_slot: u64,
}

impl Cursors {
    pub fn new() -> Self {
        Self::default()
    }

    /// 给这个对话的光标定到窗口上；返回它的编号，以及同一窗口上被替掉的别的对话的编号。
    ///
    /// 同一个对话换窗口时编号不变、旧窗口上不再记着它：光标跟着这个对话最近一次动手的窗口走。
    pub fn show(
        &mut self,
        conversation: &Conversation,
        window_id: u32,
    ) -> (CursorSlot, Vec<CursorSlot>) {
        // 一个窗口只留一个光标：别的对话停在这个窗口上的光标让给后来的。挪自己的光标不算替掉谁。
        let mut replaced = Vec::new();
        self.by_conversation.retain(|other, (slot, window)| {
            let keep = *window != window_id || other == conversation;
            if !keep {
                replaced.push(*slot);
            }
            keep
        });
        let next_slot = &mut self.next_slot;
        let entry = self
            .by_conversation
            .entry(conversation.clone())
            .or_insert_with(|| {
                let slot = CursorSlot(*next_slot);
                *next_slot += 1;
                (slot, window_id)
            });
        entry.1 = window_id;
        (entry.0, replaced)
    }

    /// 收这个对话的光标；没有为 `None`。
    pub fn hide(&mut self, conversation: &Conversation) -> Option<CursorSlot> {
        self.by_conversation
            .remove(conversation)
            .map(|(slot, _)| slot)
    }

    /// 收全部，返回被收的编号。
    pub fn hide_all(&mut self) -> Vec<CursorSlot> {
        self.by_conversation
            .drain()
            .map(|(_, (slot, _))| slot)
            .collect()
    }

    /// 窗口关掉：收停在它上面的。
    pub fn window_closed(&mut self, window_id: u32) -> Vec<CursorSlot> {
        let mut closed = Vec::new();
        self.by_conversation.retain(|_, (slot, window)| {
            let keep = *window != window_id;
            if !keep {
                closed.push(*slot);
            }
            keep
        });
        closed
    }

    pub fn is_empty(&self) -> bool {
        self.by_conversation.is_empty()
    }
}
