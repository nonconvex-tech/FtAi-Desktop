//! 固定拒绝：不论授权如何，这些应用读取也拒。与平台无关。
//!
//! - `self_app`：FtAi 正式版、小程序自己（正式与开发版）。开发版 FtAi 用的是 Electron
//!   默认包名，只靠包名拦不住，所以还要沿着调用方进程往上找父进程：调用方是 FtAi 主进程
//!   的子孙，链上任何一个 pid 就是目标应用的 pid，就说明目标是 FtAi 自己。
//! - `blocked_app`：钥匙串访问、系统的「密码」、第三方密码管理器、系统设置、
//!   登录窗口与系统授权弹框。
//!
//! 清单本身在 `cu-protocol`（`SELF_APPS`、`BLOCKED_APPS`、`covers`）：宿主插件用同一份，
//! 两处各写一份迟早会漂移。这里只保留按进程链判定「是不是自己」的那一层。

use cu_protocol::{BlockReason, ErrorCode, classify_blocked, is_self_app};
use std::collections::HashSet;

/// 父进程链最多走多少层。真实的进程树远浅于此；只为防坏数据（取父进程的函数不断给出新进程号）。
const MAX_CHAIN_LEN: usize = 256;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Refusal {
    SelfApp,
    Blocked(BlockReason),
}

impl Refusal {
    pub fn error_code(self) -> ErrorCode {
        match self {
            Refusal::SelfApp => ErrorCode::SelfApp,
            Refusal::Blocked(_) => ErrorCode::BlockedApp,
        }
    }
}

/// 判定目标应用能不能读。
/// - `target_pid`：目标应用在运行时的进程号，没运行为 `None`；
/// - `peer_chain`：调用方进程及其祖先的进程号（见 `peer_chain`）。
pub fn check_target(
    bundle_id: &str,
    target_pid: Option<i32>,
    peer_chain: &[i32],
) -> Result<(), Refusal> {
    // 先判「自己」：调用方祖先链上的应用不论包名是什么，都是 FtAi 自己。
    let is_ancestor = target_pid.is_some_and(|pid| peer_chain.contains(&pid));
    if is_ancestor || is_self_app(bundle_id) {
        return Err(Refusal::SelfApp);
    }
    match classify_blocked(bundle_id) {
        Some(reason) => Err(Refusal::Blocked(reason)),
        None => Ok(()),
    }
}

/// 从调用方进程往上找父进程，返回链（含调用方自己）。
/// 取不到父进程、遇到 pid ≤ 1 或成环就停，保证一定结束。
pub fn peer_chain(peer_pid: i32, parent_of: impl Fn(i32) -> Option<i32>) -> Vec<i32> {
    let mut chain = Vec::new();
    let mut seen = HashSet::new();
    let mut current = peer_pid;
    // pid ≤ 1 是 launchd（或无效值），它不是任何应用，链到这里为止。
    while current > 1 && chain.len() < MAX_CHAIN_LEN && seen.insert(current) {
        chain.push(current);
        match parent_of(current) {
            Some(parent) => current = parent,
            None => break,
        }
    }
    chain
}
