//! 侧聊，照 0.12 `@ftai/plugin-sessions` 的 `forkSideChat`、`listSideChats` 与 `isSideChat`：侧聊是从主对话分叉出来的普通
//! 会话，这里分叉并记下哪些会话是侧聊、侧聊自己的内容从哪里开始，界面据此把它们挡在会话列表之外、只显示侧聊自己的轮次。
//!
//! - 记录存在 `$FTAI_HOST_HOME/storages/ftai_sessions.json` 的 `side_chats` 表（键是会话 id，值是 `{startSeq}`），与 0.12 同一个
//!   文件。侧聊归档后记录也保留，界面靠它把归档的侧聊挡在归档列表之外。
//! - 并存期两个宿主都可能写这份记录（会话在哪个宿主上跑，侧聊就由哪个宿主分叉）：写之前与列出时重读，不拿内存里的旧
//!   内容盖掉另一个宿主的修改。判断某个会话是不是侧聊只看内存：会话在这个宿主上跑时，它的侧聊也是这个宿主记下的。
//! - 分叉出的会话交出之前先记下（核心在交出之前发 `agent/created`，监听者查得到它是侧聊），没交出时撤掉记录；交出之后
//!   再清理，清理失败也不让它变成出现在会话列表里的普通会话。继承来的排队与插话核心在分叉时已经撤掉，这里只清 Goal
//!   （分叉出的会话里 Goal 未激活，不清的话界面显示「未激活的目标」）。
//! - 模型在侧聊里多看到一段说明（[`SIDE_CHAT_CONTEXT`]），`send_file` 与 `chat_create` 在侧聊里拒绝，浏览器插件经
//!   [`SideChats::is_side_chat`] 收起工具。

use std::collections::HashSet;
use std::path::Path;
use std::sync::{Arc, Mutex};

use ftai_agent::engine::Engine;
use ftai_agent::fork::{ForkError, stage};
use ftai_agent::goal::{GOALS, GoalRef};
use ftai_framework::Context;
use ftai_remote::RemoteError;
use ftai_storage::{Domain, DomainSpec, storages_dir};
use serde::{Deserialize, Serialize};
use serde_json::json;
use ts_rs::TS;

const DOMAIN: DomainSpec = DomainSpec {
    name: "ftai_sessions",
    version: 1,
    tables: &[TABLE],
};
const TABLE: &str = "side_chats";

/// 给侧聊会话的说明，与 0.12 逐字相同。作为运行环境（追加在历史里的一条快照）而不是系统提示：侧聊继承了主对话的全部
/// 历史，系统提示一变，侧聊的第一个请求就用不上主对话已有的提示词缓存。回复语言由 persona 的规则决定，这里不写。
pub const SIDE_CHAT_CONTEXT: &str = "You are in a side chat: a separate thread the user opened next to their main conversation.\n\
Everything before this point was copied from the main conversation as background. It is not a task to continue.\n\
Only work on what the user asks in this side chat. Do not pick up unfinished work from the main conversation on your own.\n\
This side chat does not see later messages in the main conversation, and nothing here is passed back to it automatically.";

/// 一个侧聊：会话 id，与侧聊自己的内容从哪个事件之后开始（之前是分叉时继承的主对话历史）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct SideChat {
    pub session_id: String,
    pub start_seq: u64,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Record {
    start_seq: u64,
}

/// 侧聊记录。
pub struct SideChats {
    domain: Domain<()>,
    /// 正在级联删除的侧聊 id 集合，防止 `SessionDeleted` 重入时重复删除。
    deleting: Arc<Mutex<HashSet<String>>>,
}

struct SideChatDeletingGuard {
    deleting: Arc<Mutex<HashSet<String>>>,
    ids: Vec<String>,
}

impl Drop for SideChatDeletingGuard {
    fn drop(&mut self) {
        let mut set = self.deleting.lock().unwrap();
        for id in &self.ids {
            set.remove(id);
        }
    }
}

impl SideChats {
    pub fn open(home: &Path) -> anyhow::Result<SideChats> {
        Ok(SideChats {
            domain: Domain::open(&storages_dir(home), DOMAIN, ())?,
            deleting: Arc::default(),
        })
    }

    /// 会话是不是侧聊（含已归档的）。记录读不出时按不是处理并记日志。
    pub fn is_side_chat(&self, session_id: &str) -> bool {
        self.record(session_id)
            .unwrap_or_else(|error| {
                tracing::warn!("ftai-sessions: reading side chat {session_id} failed: {error:#}");
                None
            })
            .is_some()
    }

    fn record(&self, session_id: &str) -> anyhow::Result<Option<Record>> {
        self.domain.record(TABLE, session_id)
    }

    /// 全部侧聊（含已归档的）。
    pub fn list(&self) -> Result<Vec<SideChat>, RemoteError> {
        self.domain.reload().map_err(RemoteError::internal)?;
        let records: Vec<(String, Record)> =
            self.domain.records(TABLE).map_err(RemoteError::internal)?;
        Ok(records
            .into_iter()
            .map(|(session_id, record)| SideChat {
                session_id,
                start_seq: record.start_seq,
            })
            .collect())
    }

    /// 分叉出一个侧聊并记下它。从主对话分叉时不给 `at_seq`，取最近一轮完成之后；侧聊里编辑重发时从侧聊自己的某个位置
    /// 分叉，新会话仍是侧聊，起点沿用原侧聊的（分叉点总在起点之后）。分叉失败的业务错误码同核心的 `session.fork`。
    pub async fn fork(
        &self,
        ctx: &Context,
        engine: &Engine,
        session_id: &str,
        at_seq: Option<u64>,
    ) -> Result<SideChat, RemoteError> {
        self.domain.reload().map_err(RemoteError::internal)?;
        let source: Option<Record> = self.record(session_id).map_err(RemoteError::internal)?;
        let staged =
            stage(engine, session_id, at_seq).map_err(|error| fork_error(error, session_id))?;
        let child = staged.session().clone();
        // 从主对话分叉：起点是这次分叉的继承标记（0.12 的 inheritedEventCount）。主对话自己可能是分叉出来的（编辑重发），
        // 新会话里会有祖先那次的标记，不能在日志里取第一个
        let start_seq = match source {
            Some(source) => source.start_seq,
            None => staged.inherited_seq(),
        };
        self.domain
            .put(TABLE, &child.id, &Record { start_seq })
            .map_err(RemoteError::internal)?;
        // 分叉出来了、只是没挂上工作区：会话在，记录留着，它照样是侧聊，照常清理后再报错
        let unattached = match staged.finish().await {
            Ok(_) => None,
            Err(error @ ForkError::AttachFailed { .. }) => Some(fork_error(error, session_id)),
            Err(error) => {
                if let Err(cleanup) = self.domain.delete(TABLE, &child.id) {
                    tracing::warn!(
                        "ftai-sessions: removing the side chat record of {} failed: {cleanup:#}",
                        child.id
                    );
                }
                return Err(fork_error(error, session_id));
            }
        };
        if let Some(goals) = ctx.get(GOALS) {
            let cleared = goals.get(&child).and_then(|goal| match goal {
                Some(view) => goals
                    .clear(
                        &child,
                        &GoalRef {
                            id: view.goal.id,
                            revision: view.goal.revision,
                        },
                    )
                    .map(drop),
                None => Ok(()),
            });
            if let Err(error) = cleared {
                tracing::warn!(
                    "ftai-sessions: clearing the inherited goal of {} failed: {error:?}",
                    child.id
                );
            }
        }
        if let Some(error) = unattached {
            return Err(error);
        }
        Ok(SideChat {
            session_id: child.id.clone(),
            start_seq,
        })
    }

    /// 会话被永久删除后：先清理已删会话在 `side_chats` 表的记录，再级联永久删除所有归属于被删会话树的侧聊
    /// （含侧聊内编辑重发产生的多级侧聊），确保主对话内容不会残留在不可见的侧聊日志里。
    pub async fn handle_deleted(&self, engine: &Engine, session_ids: &[String]) {
        if session_ids.is_empty() {
            return;
        }
        self.remove(session_ids);

        let all_side_chats: HashSet<String> = match self.list() {
            Ok(list) => list.into_iter().map(|entry| entry.session_id).collect(),
            Err(error) => {
                tracing::warn!(
                    "ftai-sessions: listing side chats during cascade delete failed: {}",
                    error.message
                );
                return;
            }
        };
        if all_side_chats.is_empty() {
            return;
        }
        let headers = match engine.session_headers().await {
            Ok(headers) => headers,
            Err(error) => {
                tracing::warn!(
                    "ftai-sessions: reading session headers during cascade delete failed: {}",
                    error.message
                );
                return;
            }
        };

        // 沿 parent_session 广度收集所有属于被删会话树的侧聊（仅限登记在 side_chats 表的会话，不碰用户独立分叉）。
        let mut doomed_set: HashSet<String> = session_ids.iter().cloned().collect();
        let mut doomed_side_chats = Vec::new();
        loop {
            let mut added = false;
            for side_id in &all_side_chats {
                if doomed_set.contains(side_id) {
                    continue;
                }
                let parent_deleted = headers
                    .get(side_id)
                    .and_then(|header| header.parent_session.as_deref())
                    .is_some_and(|parent| doomed_set.contains(parent));
                if parent_deleted {
                    doomed_set.insert(side_id.clone());
                    doomed_side_chats.push(side_id.clone());
                    added = true;
                }
            }
            if !added {
                break;
            }
        }
        if doomed_side_chats.is_empty() {
            return;
        }

        // 跳过已在级联删除中的侧聊，避免内层 SessionDeleted 重入；表记录等实际删盘成功后再由内层 remove 清理。
        let pending: Vec<String> = {
            let mut deleting = self.deleting.lock().unwrap();
            doomed_side_chats
                .into_iter()
                .filter(|id| deleting.insert(id.clone()))
                .collect()
        };
        if pending.is_empty() {
            return;
        }
        let _guard = SideChatDeletingGuard {
            deleting: self.deleting.clone(),
            ids: pending.clone(),
        };

        for side_id in &pending {
            if let Err(error) = engine.delete_session(side_id, true).await {
                if error.code == "session_not_found" {
                    // 磁盘目录已不存在的孤儿侧聊记录也顺带清掉
                    self.remove(std::slice::from_ref(side_id));
                } else {
                    tracing::warn!(
                        session = side_id,
                        "ftai-sessions: cascade deleting side chat failed: {}",
                        error.message
                    );
                }
            }
        }
    }

    /// 会话被永久删除后清理 `side_chats` 表中的对应记录。
    pub fn remove(&self, session_ids: &[String]) {
        if session_ids.is_empty() {
            return;
        }
        if let Err(error) = self.domain.reload() {
            tracing::warn!(
                "ftai-sessions: reloading side chats before delete cleanup failed: {error:#}"
            );
            return;
        }
        for id in session_ids {
            if let Err(error) = self.domain.delete(TABLE, id) {
                tracing::warn!(
                    session = id,
                    "ftai-sessions: removing deleted side chat record failed: {error:#}"
                );
            }
        }
    }
}

/// 同核心 `session.fork` 的错误码与 details。
fn fork_error(error: ForkError, session_id: &str) -> RemoteError {
    let details = json!({ "sessionId": session_id });
    match error {
        ForkError::NotFound(message) => {
            RemoteError::new("session/not-found", message).with_details(details)
        }
        ForkError::Unavailable(message) => {
            RemoteError::new("session/fork-unavailable", message).with_details(details)
        }
        ForkError::AttachFailed {
            session_id,
            workspace_id,
            message,
        } => RemoteError::new("session/workspace-attach-failed", message)
            .with_details(json!({ "sessionId": session_id, "workspaceId": workspace_id })),
        ForkError::Rejected(error) => error,
        ForkError::Failed(error) => RemoteError::internal(format!("{error:#}")),
    }
}

/// 侧聊的提示段名与顺序：紧跟子 agent 的委派说明（0.12 的 `system-prompt` 的 CONTEXT_ORDERS.SUBAGENT_DELEGATION = 120）。
pub const CONTEXT_NAME: &str = "ftai:side-chat";
pub const CONTEXT_ORDER: i32 = 120 + 1;
