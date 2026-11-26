//! 给 TS 插件的 `fs` 服务（0.12 的 `ctx.fs`，SDK 另包一层）：与文件工具同一套路径解析、读取与写入。字节按 base64 传。
//!
//! 二进制由宿主写（`writeBytes`，0.12 没有）：0.12 的 documents 自己用 `node:fs` 写，写之前发起 `fs/write-intent`，只为让
//! 本轮改动记录先存下原文件，不用它的结论（默认的决定者要求文件先被 read 工具读过，documents 改已有文件就会被拒）。这里
//! 照这个用法：先跑瀑布、丢掉结论，再按调用方给的条件写。
//!
//! 二进制的写入同样按沙箱围住（crate::sandbox）：带着进行中工具调用的 token 时按那次调用的模式，声明了可以申请提权的工具是
//! 宿主在执行之前为这次调用定下的（crate::sandbox::escalate），被拒时的说明同核心文件工具、带被拒标记与提权提示；其余按
//! 那次调用所在会话的常设模式。不带 token 的写入不属于任何会话，是插件自己的动作，按部署默认的模式围住（同 0.12；插件与用户
//! 同权，不归会话的沙箱管，见 [`Policy::deployment_default`]）。
//!
//! 编辑（`editText`）的沙箱规则相同，但采用 `fs/edit-intent` 的结论：编辑按字面匹配已有的内容，没读过就改的风险比整份写入的
//! 新文件大，所以带 token 时同核心 edit 工具，这个会话的文件工具要读过这个文件，读到的版本要没过期。插件不能发起瀑布，也
//! 不能用自己的条件换掉它的结论（只能再加一个 `expected`，两个都要满足）。

use std::path::Path;
use std::sync::Arc;

use base64::Engine as _;
use ftai_ext::{
    ApiError, Caller, FailClosed, FsApi, FsDirEntry, FsEditIntentPoint, FsEditOutcome,
    FsEditRequest, FsError, FsInfo, FsIntent, FsObservation, FsObserved, FsObservedPoint,
    FsPathInfo, FsResolved, FsTarget, FsTextChunk, FsWriteIntent, FsWriteIntentPoint, FsWritten,
    ToolExecution,
};
use ftai_framework::Context;
use futures::FutureExt;
use futures::future::BoxFuture;

use super::tools::sandbox_denial;
use super::{FileSystem, TextEdit};
use crate::remote::ENGINE;
use crate::sandbox::Policy;

pub(crate) struct Fs {
    pub(crate) fs: Arc<FileSystem>,
    pub(crate) ctx: Context,
}

/// 文件服务的失败带上 0.12 的错误码，SDK 据此翻成 `FsError`。
fn failed(error: FsError) -> anyhow::Error {
    ApiError::new(error.code.as_str(), error.message).into()
}

/// 插件的一次改动的围栏。
struct WriteScope {
    /// 发起改动的工具调用；不带 token 时没有。
    execution: Option<ToolExecution>,
    policy: Policy,
    /// 这次调用定下了模式（声明了可以申请提权的工具）：被拒的说明带提权提示。
    escalable: bool,
}

impl WriteScope {
    fn of(ctx: &Context, execution: Option<String>) -> anyhow::Result<WriteScope> {
        // 给了 token 却找不到进行中的调用（已经结束或 token 不对）时不写：当成没给会让本轮改动记录悄悄漏掉这次写入
        let execution = match execution {
            Some(token) => Some(
                ctx.get(ENGINE)
                    .and_then(|engine| engine.execution(&token))
                    .ok_or_else(|| {
                        ApiError::new(
                            "invalid_params",
                            format!("execution {token} is not a running tool call"),
                        )
                    })?,
            ),
            None => None,
        };
        let (policy, escalable) = match &execution {
            Some(exec) => {
                let engine = ctx
                    .get(ENGINE)
                    .ok_or_else(|| anyhow::anyhow!("the agent core is gone"))?;
                let standing = engine
                    .permissions(&exec.agent.id)?
                    .ok_or_else(|| anyhow::anyhow!("session {} is not open", exec.agent.id))?
                    .sandbox();
                match engine.decided_mode(&exec.token) {
                    Some(mode) => (Policy { mode, ..standing }, true),
                    None => (standing, false),
                }
            }
            None => {
                let engine = ctx
                    .get(ENGINE)
                    .ok_or_else(|| anyhow::anyhow!("the agent core is gone"))?;
                (Policy::deployment_default(&engine), false)
            }
        };
        Ok(WriteScope {
            execution,
            policy,
            escalable,
        })
    }

    fn denied(&self, error: FsError) -> anyhow::Error {
        failed(if self.escalable {
            sandbox_denial(error, &self.policy)
        } else {
            error
        })
    }
}

impl FsApi for Fs {
    fn resolve(
        &self,
        _caller: &Caller,
        path: String,
        cwd: Option<String>,
    ) -> BoxFuture<'static, anyhow::Result<FsResolved>> {
        let fs = self.fs.clone();
        async move {
            let target = fs
                .resolve(&path, cwd.as_deref().map(Path::new))
                .await
                .map_err(failed)?;
            let process_path = fs.process_path(&target).to_string_lossy().into_owned();
            Ok(FsResolved {
                target,
                process_path,
            })
        }
        .boxed()
    }

    fn stat(
        &self,
        _caller: &Caller,
        target: FsTarget,
    ) -> BoxFuture<'static, anyhow::Result<Option<FsInfo>>> {
        let fs = self.fs.clone();
        async move { fs.stat(&target).await.map_err(failed) }.boxed()
    }

    fn read_bytes(
        &self,
        _caller: &Caller,
        target: FsTarget,
        max_bytes: u64,
    ) -> BoxFuture<'static, anyhow::Result<String>> {
        let fs = self.fs.clone();
        async move {
            let bytes = fs.read_bytes(&target, max_bytes).await.map_err(failed)?;
            Ok(base64::engine::general_purpose::STANDARD.encode(bytes))
        }
        .boxed()
    }

    fn write_bytes(
        &self,
        _caller: &Caller,
        target: FsTarget,
        data: String,
        execution: Option<String>,
        expected: Option<FsWriteIntent>,
    ) -> BoxFuture<'static, anyhow::Result<FsWritten>> {
        let (fs, ctx) = (self.fs.clone(), self.ctx.clone());
        async move {
            let data = base64::engine::general_purpose::STANDARD
                .decode(&data)
                .map_err(|error| ApiError::new("invalid_params", format!("data: {error}")))?;
            let scope = WriteScope::of(&ctx, execution)?;
            // 结论不用（见模块说明）；监听者的失败照 0.12 让这次写入失败
            ctx.waterfall::<FsWriteIntentPoint, _, _>(
                FsIntent {
                    target: target.clone(),
                    execution: scope.execution.clone(),
                },
                |_| async { Ok(None) },
            )
            .await
            .map_err(failed)?;
            fs.write_bytes(&target, data, expected, &scope.policy)
                .await
                .map_err(|error| scope.denied(error))
        }
        .boxed()
    }

    fn lstat(
        &self,
        _caller: &Caller,
        path: String,
        cwd: Option<String>,
    ) -> BoxFuture<'static, anyhow::Result<Option<FsPathInfo>>> {
        let fs = self.fs.clone();
        async move {
            fs.lstat(&path, cwd.as_deref().map(Path::new))
                .await
                .map_err(failed)
        }
        .boxed()
    }

    fn read_text(
        &self,
        _caller: &Caller,
        target: FsTarget,
    ) -> BoxFuture<'static, anyhow::Result<String>> {
        let fs = self.fs.clone();
        async move { fs.read_text(&target).await.map_err(failed) }.boxed()
    }

    fn read_text_chunk(
        &self,
        _caller: &Caller,
        target: FsTarget,
        offset: u64,
    ) -> BoxFuture<'static, anyhow::Result<FsTextChunk>> {
        let fs = self.fs.clone();
        async move { fs.read_text_chunk(&target, offset).await.map_err(failed) }.boxed()
    }

    fn read_byte_range(
        &self,
        _caller: &Caller,
        target: FsTarget,
        offset: u64,
        length: u64,
    ) -> BoxFuture<'static, anyhow::Result<String>> {
        let fs = self.fs.clone();
        async move {
            let bytes = fs
                .read_byte_range(&target, offset, length)
                .await
                .map_err(failed)?;
            Ok(base64::engine::general_purpose::STANDARD.encode(bytes))
        }
        .boxed()
    }

    fn list_dir(
        &self,
        _caller: &Caller,
        target: FsTarget,
    ) -> BoxFuture<'static, anyhow::Result<Vec<FsDirEntry>>> {
        let fs = self.fs.clone();
        async move { fs.list_dir(&target).await.map_err(failed) }.boxed()
    }

    fn edit_text(
        &self,
        _caller: &Caller,
        target: FsTarget,
        edit: FsEditRequest,
        execution: Option<String>,
        expected: Option<String>,
    ) -> BoxFuture<'static, anyhow::Result<FsEditOutcome>> {
        let (fs, ctx) = (self.fs.clone(), self.ctx.clone());
        async move {
            let scope = WriteScope::of(&ctx, execution)?;
            // 不带 token 的编辑不属于任何工具调用，不问瀑布：它的默认结论要求会话的文件工具读过这个文件，观察策略也只认工具调用
            let expected = match &scope.execution {
                None => expected,
                Some(_) => {
                    let decided = ctx
                        .waterfall::<FsEditIntentPoint, _, _>(
                            FsIntent {
                                target: target.clone(),
                                execution: scope.execution.clone(),
                            },
                            |_| async { Ok(None) },
                        )
                        .await;
                    Ok::<_, FsError>(expected)
                        .tightened(decided)
                        .map_err(failed)?
                }
            };
            let edit = TextEdit {
                old_string: edit.old_string,
                new_string: edit.new_string,
                replace_all: edit.replace_all,
            };
            let edited = fs
                .edit_text(&target, edit, expected, &scope.policy)
                .await
                .map_err(|error| scope.denied(error))?;
            // 同核心 edit 工具：之后的文件工具按这个版本核对，不用重读
            if scope.execution.is_some() {
                ctx.emit::<FsObservedPoint>(FsObserved {
                    target,
                    observation: FsObservation::Present {
                        version: edited.version.clone(),
                    },
                    execution: scope.execution,
                })
                .await;
            }
            Ok(FsEditOutcome {
                version: edited.version,
                before: edited.before,
                after: edited.after,
            })
        }
        .boxed()
    }
}
