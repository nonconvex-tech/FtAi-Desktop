//! 交接的事务记录，照 0.12 的 `worktree/handoff-journal.ts`（移植自 Tauri 版 `git_worktree.rs`）。每笔交接一个目录
//! `<root>/<transactionId>/`：`snapshot/` 是源工作区的完整快照（见 handoff_state.rs），`transaction-<序号>-<阶段>.json`
//! 是检出拓扑与已完成的阶段。
//!
//! 阶段记录只追加、不改写：每到一个阶段写一个新文件并落盘，崩溃时最多丢掉正在写的那一个；读回时取序号最大、能解析的那个。
//! 快照与第一份记录都落盘后，交接才开始改动 git。成功后记录保留，直到界面把新的绑定落盘后确认（acknowledge）才删除；
//! 界面的写前意图与这里的记录同名，启动时据此收敛中断的交接。文件格式与 0.12 相同。

use std::io;
use std::path::{Path, PathBuf};

use ftai_remote::RemoteError;
use serde::{Deserialize, Serialize};
use serde_json::json;

use crate::types::{WorktreeHandoffCheckout, WorktreeHandoffDirection};
use crate::worktree::fs::{lstat, other};
use crate::worktree::handoff_state::{
    HandoffState, persist_handoff_state, sync_directory, write_synced,
};

pub const JOURNAL_VERSION: u32 = 1;
const SNAPSHOT_DIR: &str = "snapshot";

/// 已完成的阶段，按执行顺序。
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum JournalStage {
    Captured,
    TargetCheckedOut,
    TargetApplied,
    SourceCleared,
    SourceReleased,
    Completed,
}

const STAGES: [JournalStage; 6] = [
    JournalStage::Captured,
    JournalStage::TargetCheckedOut,
    JournalStage::TargetApplied,
    JournalStage::SourceCleared,
    JournalStage::SourceReleased,
    JournalStage::Completed,
];

impl JournalStage {
    fn file_name(self) -> String {
        let index = STAGES.iter().position(|stage| *stage == self).unwrap_or(0);
        let name = serde_json::to_value(self)
            .ok()
            .and_then(|value| value.as_str().map(str::to_owned))
            .unwrap_or_default();
        format!("transaction-{index}-{name}.json")
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HandoffJournal {
    pub version: u32,
    pub transaction_id: String,
    /// 仓库根。
    pub project_path: String,
    pub managed_worktree_path: String,
    pub source_path: String,
    pub target_path: String,
    pub task_branch: String,
    pub direction: WorktreeHandoffDirection,
    pub released_checkout: WorktreeHandoffCheckout,
    pub target_checkout_before: WorktreeHandoffCheckout,
    pub displaced_checkout: WorktreeHandoffCheckout,
    pub moved_changes: bool,
    pub stage: JournalStage,
}

/// 事务 ID 也是目录名：只允许字母数字、`-`、`_`，最长 128。
pub fn valid_transaction_id(transaction_id: &str) -> bool {
    (1..=128).contains(&transaction_id.len())
        && transaction_id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
}

pub fn invalid_transaction_id(transaction_id: &str) -> RemoteError {
    RemoteError::new(
        "ftai-worktree/handoff-transaction-id-invalid",
        format!("invalid handoff transaction id: {transaction_id}"),
    )
    .with_details(json!({}))
}

pub fn snapshot_dir(transaction_dir: &Path) -> PathBuf {
    transaction_dir.join(SNAPSHOT_DIR)
}

/// 写一份阶段记录。同一阶段已经写过时不重写（重复确认完成时会这样）。
fn write_journal(transaction_dir: &Path, journal: &HandoffJournal) -> io::Result<()> {
    let path = transaction_dir.join(journal.stage.file_name());
    let json = serde_json::to_string_pretty(journal).map_err(io::Error::other)?;
    match write_synced(&path, json.as_bytes()) {
        Ok(()) => {}
        Err(error) if error.kind() == io::ErrorKind::AlreadyExists => return Ok(()),
        Err(error) => {
            // 写了一半的文件删掉，读回时不会被它挡住
            let _ = std::fs::remove_file(&path);
            return Err(error);
        }
    }
    sync_directory(transaction_dir)
}

#[derive(Debug, Clone)]
pub struct HandoffTransactions {
    root: PathBuf,
}

impl HandoffTransactions {
    /// `root` 是事务记录的根目录（`FTAI_HOST_HOME/worktree-handoffs`）。
    pub fn new(root: PathBuf) -> HandoffTransactions {
        HandoffTransactions { root }
    }

    pub fn root(&self) -> &Path {
        &self.root
    }

    /// 事务目录；ID 不合规时报错。
    pub fn dir(&self, transaction_id: &str) -> Result<PathBuf, RemoteError> {
        if !valid_transaction_id(transaction_id) {
            return Err(invalid_transaction_id(transaction_id));
        }
        Ok(self.root.join(transaction_id))
    }

    /// 建一笔新事务：先写完整快照，再写第一份记录；任一步失败都删掉整个目录。
    pub fn create(
        &self,
        journal: &HandoffJournal,
        state: &HandoffState,
    ) -> Result<PathBuf, RemoteError> {
        let transaction_dir = self.dir(&journal.transaction_id)?;
        std::fs::create_dir_all(&self.root).map_err(|error| other(error.to_string()))?;
        if lstat(&transaction_dir).is_some() {
            return Err(other(format!(
                "handoff transaction already exists: {}",
                journal.transaction_id
            )));
        }
        std::fs::create_dir(&transaction_dir).map_err(|error| other(error.to_string()))?;
        let written = sync_directory(&self.root)
            .map_err(|error| other(error.to_string()))
            .and_then(|()| persist_handoff_state(state, &snapshot_dir(&transaction_dir)))
            .and_then(|()| {
                write_journal(&transaction_dir, journal).map_err(|error| other(error.to_string()))
            });
        if let Err(error) = written {
            let _ = std::fs::remove_dir_all(&transaction_dir);
            return Err(error);
        }
        Ok(transaction_dir)
    }

    /// 记下又完成了一个阶段，返回新的记录。
    pub fn advance(
        &self,
        transaction_dir: &Path,
        journal: &HandoffJournal,
        stage: JournalStage,
    ) -> Result<HandoffJournal, RemoteError> {
        let next = HandoffJournal {
            stage,
            ..journal.clone()
        };
        write_journal(transaction_dir, &next).map_err(|error| other(error.to_string()))?;
        Ok(next)
    }

    /// 读回最新的记录。一份记录都没有时为 None：快照写到一半就退出了，git 还没改动。
    /// 有记录但都读不了时报最后一个错误。
    pub fn load(&self, transaction_dir: &Path) -> Result<Option<HandoffJournal>, RemoteError> {
        let mut last_error = None;
        for stage in STAGES.iter().rev() {
            let raw = match std::fs::read_to_string(transaction_dir.join(stage.file_name())) {
                Ok(raw) => raw,
                Err(error) if error.kind() == io::ErrorKind::NotFound => continue,
                Err(error) => return Err(other(error.to_string())),
            };
            match serde_json::from_str(&raw) {
                Ok(journal) => return Ok(Some(journal)),
                Err(error) => last_error = Some(other(error.to_string())),
            }
        }
        match last_error {
            Some(error) => Err(error),
            None => Ok(None),
        }
    }

    pub fn remove(&self, transaction_dir: &Path) -> Result<(), RemoteError> {
        match std::fs::remove_dir_all(transaction_dir) {
            Ok(()) => {}
            Err(error) if error.kind() == io::ErrorKind::NotFound => {}
            Err(error) => return Err(other(error.to_string())),
        }
        let _ = sync_directory(&self.root);
        Ok(())
    }

    /// 删掉界面已不再引用的事务（界面把新绑定落盘后、确认前退出时会留下）。
    /// 不是目录的条目不动；ID 不合规时整个拒绝，不删任何东西。
    pub fn prune(&self, known_transaction_ids: &[String]) -> Result<(), RemoteError> {
        if let Some(invalid) = known_transaction_ids
            .iter()
            .find(|id| !valid_transaction_id(id))
        {
            return Err(invalid_transaction_id(invalid));
        }
        let entries = match std::fs::read_dir(&self.root) {
            Ok(entries) => entries,
            Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(()),
            Err(error) => return Err(other(error.to_string())),
        };
        for entry in entries.filter_map(Result::ok) {
            let name = entry.file_name().to_string_lossy().into_owned();
            if entry.file_type().is_ok_and(|kind| kind.is_dir())
                && !known_transaction_ids.contains(&name)
            {
                self.remove(&entry.path())?;
            }
        }
        Ok(())
    }
}
