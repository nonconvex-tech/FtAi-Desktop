//! 会话与对话的补充，照 0.12 的 `@ftai/plugin-sessions`：模型的 `send_file`（[`send_file`]）与 `chat_create`
//! （[`chat_create`]）、界面切换会话的工作目录（宿主协议 `ftaiSessions.setWorkingDirectory`）、暂存附件与定位历史里的文件
//! 附件（[`attachments`]），以及侧聊（[`side_chat`]，`ftaiSessions.forkSideChat`、`listSideChats`；别的插件经服务
//! [`FTAI_SESSIONS`] 判断会话是不是侧聊）。
//!
//! 与 0.12 的差别：新侧聊不发 `ftai-sessions/side-chat`。浏览器插件每一步组装之前按 [`SideChats::is_side_chat`] 重新判断
//! 收不收起工具，不需要这个通知。

pub mod attachments;
pub mod chat_create;
pub mod send_file;
pub mod side_chat;

use std::path::PathBuf;
use std::sync::Arc;

use ftai_agent::attachments::ATTACHMENTS;
use ftai_agent::registry::{PromptContext, TOOLS, ToolGroup};
use ftai_agent::remote::ENGINE;
use ftai_ext::{SessionDeleted, ToolExecution};
use ftai_framework::{Context, PluginSpec, ServiceKey};
use ftai_remote::{REMOTE, RemoteError};
use futures::FutureExt;
use serde::Deserialize;
use serde_json::{Value, json};

use crate::attachments::{FilePathParams, StageParams, file_attachment_path, stage_attachments};
use crate::chat_create::chat_create_tool;
use crate::send_file::send_file_tool;
pub use crate::side_chat::SideChats;
use crate::side_chat::{CONTEXT_NAME, CONTEXT_ORDER, SIDE_CHAT_CONTEXT};

/// 侧聊记录：别的插件（浏览器、remote-control）经它判断会话是不是侧聊。
pub const FTAI_SESSIONS: ServiceKey<SideChats> = ServiceKey::new("ftaiSessions");

/// `send_file` 与 `chat_create` 在索引表里的组。
const SEND_FILE_GROUP: &str = "send-file";
const CHAT_CREATE_GROUP: &str = "chat-create";

#[derive(Deserialize)]
struct Config {
    /// 宿主数据目录（`FTAI_HOST_HOME`）：读会话头判断来源对话。
    home: PathBuf,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ForkSideChatParams {
    session_id: String,
    #[serde(default)]
    at_seq: Option<Value>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SetWorkingDirectoryParams {
    session_id: String,
    path: String,
}

/// 分叉点：省略或 null 时取最近一轮完成之后，给了就要是非负的安全整数（同核心的 `session.fork`）。
fn at_seq(value: Option<Value>) -> Result<Option<u64>, RemoteError> {
    match value {
        None | Some(Value::Null) => Ok(None),
        Some(value) => value
            .as_u64()
            .filter(|seq| *seq < 1 << 53)
            .map(Some)
            .ok_or_else(|| {
                RemoteError::new(
                    "gateway/bad-request",
                    "atSeq must be a non-negative safe integer",
                )
            }),
    }
}

pub fn plugin() -> PluginSpec {
    PluginSpec::new("sessions", |ctx: Context, config: Config| async move {
        let registry = ctx
            .get(TOOLS)
            .ok_or_else(|| anyhow::anyhow!("tool registry is gone"))?;
        let engine = ctx
            .get(ENGINE)
            .ok_or_else(|| anyhow::anyhow!("agent engine is not provided"))?;
        let side_chats = Arc::new(SideChats::open(&config.home)?);
        ctx.provide(FTAI_SESSIONS, side_chats.clone())?;
        let cleaning = side_chats.clone();
        let cleaning_engine = engine.clone();
        ctx.on::<SessionDeleted, _, _>(move |session_ids: Vec<String>| {
            let side_chats = cleaning.clone();
            let engine = cleaning_engine.clone();
            async move {
                side_chats.handle_deleted(&engine, &session_ids).await;
            }
        });
        let store = Arc::new(ftai_session::SessionStore::new(&config.home));
        let refusing = side_chats.clone();
        let refusal = Arc::new(move |session_id: &str| {
            let origin = store
                .find(session_id)
                .and_then(|listed| listed.header.origin);
            if origin.as_deref() == Some("subagent") {
                return Some("send_file is not available to sub-agents".to_owned());
            }
            refusing
                .is_side_chat(session_id)
                .then(|| "send_file is not available in a side chat".to_owned())
        });
        // 注册挂在插件的作用域上：停用时撤销。两个工具都用得少，按需加载，各占索引表一行
        registry.register_deferred(&ctx, None, SEND_FILE_GROUP, send_file_tool(refusal))?;
        registry.tool_group(
            &ctx,
            SEND_FILE_GROUP,
            ToolGroup {
                purpose: "Deliver local files or images to the user on their own, outside the reply text".into(),
                instructions: String::new(),
            },
        );
        registry.register_deferred(
            &ctx,
            None,
            CHAT_CREATE_GROUP,
            chat_create_tool(ctx.clone(), Arc::downgrade(&engine), side_chats.clone()),
        )?;
        registry.tool_group(
            &ctx,
            CHAT_CREATE_GROUP,
            ToolGroup {
                purpose: "Start a separate user chat that works on its own prompt now, only when the user asks for one".into(),
                instructions: String::new(),
            },
        );
        // 侧聊里同样禁止 present（与 send_file 保持一致），经注册表关口拦截而不依赖 present 插件的启停顺序。
        let present_side_chats = side_chats.clone();
        registry.guard(
            &ctx,
            None,
            Arc::new(move |exec: ToolExecution| {
                let reason = (exec.name == "present"
                    && present_side_chats.is_side_chat(&exec.agent.id))
                .then(|| "present is not available in a side chat".to_owned());
                async move { Ok(reason) }.boxed()
            }),
            false,
        );
        let marking = side_chats.clone();
        registry.context(
            &ctx,
            None,
            PromptContext {
                name: CONTEXT_NAME.into(),
                order: CONTEXT_ORDER,
                text: Arc::new(move |input| {
                    if marking.is_side_chat(input.session_id) {
                        SIDE_CHAT_CONTEXT.to_owned()
                    } else {
                        String::new()
                    }
                }),
            },
        )?;
        let store = ctx
            .get(ATTACHMENTS)
            .ok_or_else(|| anyhow::anyhow!("attachment store is not provided"))?;
        let remote = ctx
            .get(REMOTE)
            .ok_or_else(|| anyhow::anyhow!("remote is not provided"))?;
        let shared = engine.clone();
        remote.call(
            &ctx,
            "ftaiSessions.setWorkingDirectory",
            move |params: SetWorkingDirectoryParams| {
                let engine = shared.clone();
                // 切换会话的工作目录（worktree 会话在每次发送前、交接后由界面调用）
                async move {
                    let directory = ftai_agent::working_directory::set_for_session(
                        &engine,
                        &params.session_id,
                        &params.path,
                    )
                    .await?;
                    Ok::<Value, RemoteError>(json!(directory))
                }
            },
        )?;
        remote.call(&ctx, "ftaiSessions.stageAttachments", {
            let (engine, store) = (engine.clone(), store.clone());
            move |params: StageParams| {
                let (engine, store) = (engine.clone(), store.clone());
                async move { stage_attachments(&engine, &store, params).await }
            }
        })?;
        remote.call(&ctx, "ftaiSessions.forkSideChat", {
            let (ctx, side_chats) = (ctx.clone(), side_chats.clone());
            move |params: ForkSideChatParams| {
                let (ctx, engine, side_chats) = (ctx.clone(), engine.clone(), side_chats.clone());
                async move {
                    let at_seq = at_seq(params.at_seq)?;
                    side_chats
                        .fork(&ctx, &engine, &params.session_id, at_seq)
                        .await
                }
            }
        })?;
        remote.call(&ctx, "ftaiSessions.listSideChats", move |(): ()| {
            let side_chats = side_chats.clone();
            async move { side_chats.list() }
        })?;
        remote.call(
            &ctx,
            "ftaiSessions.fileAttachmentPath",
            move |params: FilePathParams| {
                let store = store.clone();
                async move { file_attachment_path(&store, params) }
            },
        )?;
        Ok(())
    })
    .inject(&[
        TOOLS.name(),
        ENGINE.name(),
        ATTACHMENTS.name(),
        REMOTE.name(),
    ])
}
