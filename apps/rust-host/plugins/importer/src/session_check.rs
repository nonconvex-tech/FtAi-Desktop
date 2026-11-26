//! 写入前检查一份完整的会话日志能不能读回来（同 0.12 导入器的 `session-log-check.ts`，换成 Rust 核心自己的读法）。
//!
//! 会话一旦写下就删不掉、改不了，所以写之前在内存里把 0.13 打开它时的读法走一遍：头与每个事件行按落盘的格式写出再读回（信封的
//! 键与取值、seq 连续），再像续聊时那样从日志重建模型的上下文（`ftai_agent::context::build`：可见历史的折叠、消息的形状）。
//! 核心没有 0.12 的 v4 关系校验（轮次与步骤的配对、工具调用与结果等）：移除 0.12 代码之前在样本跑批里用 0.12 自己的代码核对过；
//! 之后由导入结果与 TS 导入器在样本上写下的会话日志逐条对照（`tests/import_sessions.rs`），保证装回 0.12 也打得开。

use ftai_agent::context::{Projection, build};
use ftai_session::{Event, Header};

use crate::errors::ImportError;

fn unreadable(id: &str, reason: impl std::fmt::Display) -> ImportError {
    ImportError::unexpected(format!("session {id} would not read back: {reason}"))
}

/// 检查会话日志；读不回来时报错，一行都不写。
pub async fn check_session_log(header: &Header, events: &[Event]) -> Result<(), ImportError> {
    let id = &header.id;
    let line = serde_json::to_string(header).map_err(|error| unreadable(id, error))?;
    let back: Header = serde_json::from_str(&line).map_err(|error| unreadable(id, error))?;
    if &back != header {
        return Err(unreadable(id, "the header changes when written"));
    }
    for (index, event) in events.iter().enumerate() {
        let back = Event::from_line(&event.to_line())
            .map_err(|error| unreadable(id, format!("{error:#}")))?;
        if back.seq != index as u64 {
            return Err(unreadable(
                id,
                format!("event seq {} at row {index}", back.seq),
            ));
        }
        if &back != event {
            return Err(unreadable(
                id,
                format!("event {index} changes when written"),
            ));
        }
    }
    build(events, Projection::TEXT)
        .await
        .map_err(|error| unreadable(id, error))?;
    Ok(())
}
