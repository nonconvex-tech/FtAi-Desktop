//! 请求是哪个对话发来的。与平台无关。
//!
//! 几个对话共用一个小程序，读写记录与前台被抢的回报要按对话分开记；这里只管认「是不是同一个对话」。

use std::fmt;
use std::sync::Arc;

/// 一个对话。请求不带 `caller` 的都是同一个匿名对话，与带的（哪怕 id 是空串）算不同的对话。
///
/// 对话 id 不进日志：`Debug` 不写它，免得哪一行日志顺手把整个结构打出来。
#[derive(Clone, PartialEq, Eq, Hash)]
pub struct Conversation(Option<Arc<str>>);

impl Conversation {
    /// 不带 `caller` 的请求。
    pub fn anonymous() -> Conversation {
        Conversation(None)
    }

    /// 带 `caller` 的请求，`id` 是它的 `conversation`。
    pub fn named(id: &str) -> Conversation {
        Conversation(Some(Arc::from(id)))
    }
}

impl fmt::Debug for Conversation {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(match self.0 {
            Some(_) => "Conversation(named)",
            None => "Conversation(anonymous)",
        })
    }
}
