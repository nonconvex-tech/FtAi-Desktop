//! 会话存储：0.12 的会话格式 v4。路径（paths）、行格式（format）、zstd 容器（container）、
//! 写锁（lock）与读写（store）；会话事件的语义（轮次、模型可见历史）在 Agent 核心里。

pub mod container;
pub mod format;
pub mod lock;
pub mod paths;
pub mod store;

pub use format::{Event, Header, SurfaceOp};
pub use store::{Listed, Loaded, LogLines, Scanned, SessionStore, Stamp, Writer, now_millis};
