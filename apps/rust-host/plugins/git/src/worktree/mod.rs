//! 应用托管的 worktree（`ftaiWorktree`）：创建、清理、快照与恢复（[`manager`]），以及交接（[`handoff`]）。
//!
//! 由界面的操作触发（新对话选「新工作树」、交接菜单、恢复卡、设置页、自动清理），不经模型，所以不进沙箱、不走审批。
//! worktree 放在 `FTAI_HOST_HOME/worktrees`、交接的事务记录放在 `FTAI_HOST_HOME/worktree-handoffs`：与旧版共用 `~/.ftai` 时，
//! 两版会把对方建的 worktree 当成无主的清理掉。

pub mod fs;
pub mod git;
pub mod handoff;
pub mod handoff_journal;
pub mod handoff_state;
pub mod include;
pub mod local_state;
pub mod manager;
pub mod snapshot;
