//! 工具调用经过插件的几个点（0.12 的 `tools` 的 dispatch 与 finalize 两段）：`tools/execute` 包住执行，`tools/post-execute` 与
//! `finalizeContent` 在结果写进会话之前。Agent 回路（crate::turn）与 `ctx.tools.execute` 共用，都走这里。
//!
//! 这些点都可能在做脱敏或审计，失败的语义统一是 fail-closed：超时、插件崩溃、给的东西不对时，结果换成固定的失败文本，绝不回退到
//! 原文。没有监听者、工具没声明时不产生跨进程调用，也不转换结果。

use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use ftai_ext::{
    HOOK_FAILURE_NAME, PostExecuteDecision, ToolExecution, ToolResultData, ToolSettled,
    ToolsExecute, ToolsPostExecute, UserContent, UserMessage,
};
use ftai_framework::Context;
use ftai_session::Event;
use futures::FutureExt;
use futures::future::BoxFuture;
use serde_json::{Value, json};
use tokio::sync::watch;

use crate::attachments::ATTACHMENTS;
use crate::driving::block_readable;
use crate::registry::{ToolContent, ToolExecutor, ToolRegistry, ToolResult};
use crate::turn::{bound_summary, or_cancelled};

/// 等 `finalizeContent` 的上限；超时按失败。
const FINALIZE_TIMEOUT: Duration = Duration::from_secs(30);
/// 这一轮已经取消时等 `finalizeContent` 的上限：还要给取消的结果一次改写的机会，但不能挂住这一轮的收尾。
const FINALIZE_GRACE: Duration = Duration::from_secs(2);
/// 等工具卡片视图的上限：只影响显示，等不到就不要了。
const PRESENT_TIMEOUT: Duration = Duration::from_secs(2);
/// 一个工具卡片视图最多多大（序列化后的字节数），超过不要，随会话落盘的不能没有边。
const MAX_VIEW_BYTES: usize = 64 * 1024;

/// 工具卡片视图的插件记录（模型看不到，0.12 按 ignorable 跳过），界面读它显示标题与展示内容。
const CALL_VIEW_RECORD: &str = "plugin:tool-view/call";
const RESULT_VIEW_RECORD: &str = "plugin:tool-view/result";

/// 插件的上下文写进会话时用的来源（见 [`plugin_context`]）。
const NOTICE_SOURCE: &str = "tool-jobs";

impl ToolResult {
    /// 派发之前的拦截点所在的插件进程不在（崩溃、正在重启）：这次调用不执行。
    pub(crate) fn dispatch_held() -> ToolResult {
        ToolResult::failed(
            "the checks this tool call has to pass are not available right now, so it was not executed; try again shortly",
            HOOK_FAILURE_NAME,
            "TOOL_CHECKS_UNAVAILABLE",
        )
    }

    /// 只能拒绝的关口超时或失败：这次调用不执行。
    pub(crate) fn guard_failed() -> ToolResult {
        ToolResult::failed(
            "a check on this tool call did not finish, so it was not executed",
            HOOK_FAILURE_NAME,
            "TOOL_GUARD_FAILED",
        )
    }

    /// `tools/post-execute` 超时、崩溃、给的东西不对，或它的进程不在。
    fn result_withheld() -> ToolResult {
        ToolResult::failed(
            "the tool result was withheld because a check on it did not finish",
            HOOK_FAILURE_NAME,
            "TOOL_RESULT_WITHHELD",
        )
    }

    /// `finalizeContent` 超时、失败或给的东西不对。
    fn finalize_failed() -> ToolResult {
        ToolResult::failed(
            "the tool result was withheld because its final processing did not finish",
            HOOK_FAILURE_NAME,
            "TOOL_FINALIZE_FAILED",
        )
    }

    /// `tools/execute` 给了对不上的结果：同它的监听者失败。
    fn execute_hook_failed() -> ToolResult {
        ToolResult::failed(
            ftai_ext::EXECUTE_HOOK_FAILED,
            HOOK_FAILURE_NAME,
            ftai_ext::EXECUTE_HOOK_FAILED_CODE,
        )
    }
}

/// 执行一次调用，有 `tools/execute` 的监听者时包在里面。监听者改不了参数与调用身份：最内层用这里留下的这一份，不看瀑布往下传的。
pub(crate) fn dispatch(
    ctx: &Context,
    executor: Arc<dyn ToolExecutor>,
    exec: ToolExecution,
    cwd: PathBuf,
) -> BoxFuture<'static, ToolResult> {
    if !ctx.listened::<ToolsExecute>() {
        return executor.execute(exec, cwd);
    }
    let ctx = ctx.clone();
    async move {
        // 内层最后一次的结果：包装者原样交回时就用它（通常如此），不再当作插件给的内容核对
        let inner: Arc<Mutex<Option<ToolResult>>> = Arc::default();
        let (body, last, input) = (exec.clone(), inner.clone(), exec);
        let data = ctx
            .waterfall::<ToolsExecute, _, _>(input, move |_| {
                let (executor, body, cwd, last) =
                    (executor.clone(), body.clone(), cwd.clone(), last.clone());
                async move {
                    let result = executor.execute(body, cwd).await;
                    let data = result.data();
                    *last.lock().unwrap() = Some(result);
                    data
                }
            })
            .await;
        let unchanged = inner
            .lock()
            .unwrap()
            .take()
            .filter(|result| result.data() == data);
        match unchanged {
            Some(result) => result,
            None => match plugin_result(&ctx, data).await {
                Ok(result) => result,
                Err(error) => {
                    tracing::warn!("tools/execute gave an invalid result: {error}");
                    ToolResult::execute_hook_failed()
                }
            },
        }
    }
    .boxed()
}

/// 插件给的结果：图片要在附件存储里，上下文要过 [`plugin_context`]。失败时没有给错误名与错误码的就不带（同 0.12 的普通异常）。
pub async fn plugin_result(ctx: &Context, data: ToolResultData) -> Result<ToolResult, String> {
    content_readable(ctx, &data.content).await?;
    Ok(ToolResult {
        content: data.content,
        is_error: data.is_error,
        error: data.error.and_then(|failure| failure.info),
        meta: data.meta,
        contexts: plugin_contexts(ctx, data.additional_contexts).await?,
        concludes_turn: !data.is_error && data.concludes_turn == Some(true),
    })
}

/// 插件给的上下文（`deferContext`、`additionalContexts`）换成写进会话的消息。
async fn plugin_contexts(
    ctx: &Context,
    contexts: Option<Vec<UserMessage>>,
) -> Result<Vec<Value>, String> {
    let mut messages = Vec::new();
    for context in contexts.into_iter().flatten() {
        for block in &context.content {
            block_readable(ctx, block).await?;
        }
        messages.push(plugin_context(context)?);
    }
    Ok(messages)
}

/// 插件的上下文写进会话时的来源。
///
/// 不能是 `user`：那是用户亲自发的，界面按它显示、会话目录按它排序。其余的来源统一写成已经核对过的 `tool-jobs` 通知（会话格式 v4
/// 冻结，`session-shapes.json` 里没有插件自定义的来源；这个来源只有形状的约定，没有读它做判断的地方），原来的 `kind` 留在摘要里，
/// 也挡住冒充宿主的来源（`runtime-context`、`goal` 等是有人读的）。
fn plugin_context(mut message: UserMessage) -> Result<Value, String> {
    message.check_source()?;
    let kind = message.source["kind"].as_str().unwrap_or_default();
    if kind == "user" {
        return Err("a tool context cannot have source kind user".to_owned());
    }
    let shaped = kind == NOTICE_SOURCE
        && message.source["form"] == "notice"
        && message.source["summary"].is_string()
        && message.source.as_object().is_some_and(|map| map.len() == 3);
    if !shaped {
        let text = message.content.iter().find_map(|block| match block {
            UserContent::Text { text } => Some(text.as_str()),
            _ => None,
        });
        let summary = format!("{kind}: {}", text.unwrap_or_default());
        message.source = json!({
            "kind": NOTICE_SOURCE,
            "form": "notice",
            "summary": bound_summary(&summary),
        });
    }
    serde_json::to_value(&message).map_err(|error| error.to_string())
}

/// 编出来的图片引用写进会话后，之后的请求都读不出这张图：先到附件存储里核对。
async fn content_readable(ctx: &Context, content: &[ToolContent]) -> Result<(), String> {
    for block in content {
        if let ToolContent::Image { attachment } = block {
            let id = &attachment.attachment_id;
            let store = ctx
                .get(ATTACHMENTS)
                .ok_or_else(|| format!("image {id}: the attachment store is not available"))?;
            store
                .read_image(attachment)
                .await
                .map_err(|error| format!("image {id}: {error}"))?;
        }
    }
    Ok(())
}

/// 经 `tools/post-execute`（调用方跳过取消时宿主给的固定文本）。
///
/// 这一轮已经取消时不再等监听者，也不把它没看过的内容写进会话：换成取消的结果（0.12 同样把取消之后成功的结果换掉）。没有监听者时
/// 结果不变。它的进程不在时（见 `ToolRegistry::hold_hooks`）结果换成固定的失败文本。
pub(crate) async fn post_execute(
    ctx: &Context,
    registry: &ToolRegistry,
    cancel: &mut watch::Receiver<bool>,
    exec: &ToolExecution,
    result: ToolResult,
) -> ToolResult {
    let held = registry.held_hooks().results;
    if !held && !ctx.listened::<ToolsPostExecute>() {
        return result;
    }
    if held {
        return ToolResult::result_withheld();
    }
    if *cancel.borrow() {
        return ToolResult::aborted(true);
    }
    let waiting = ctx.waterfall::<ToolsPostExecute, _, _>(
        ToolSettled {
            exec: exec.clone(),
            result: result.data(),
        },
        |_| async { PostExecuteDecision::accept() },
    );
    let Some(decision) = or_cancelled(cancel, waiting).await else {
        return ToolResult::aborted(true);
    };
    match apply_decision(ctx, result, decision).await {
        Ok(result) => result,
        Err(error) => {
            tracing::warn!(tool = exec.name, "tools/post-execute failed: {error}");
            ToolResult::result_withheld()
        }
    }
}

async fn apply_decision(
    ctx: &Context,
    result: ToolResult,
    decision: PostExecuteDecision,
) -> Result<ToolResult, String> {
    match decision {
        PostExecuteDecision::Accept {
            content,
            additional_contexts,
        } => {
            if let Some(content) = &content {
                content_readable(ctx, content).await?;
            }
            let added = plugin_contexts(ctx, additional_contexts).await?;
            let mut result = ToolResult {
                content: content.unwrap_or(result.content),
                ..result
            };
            result.contexts.extend(added);
            Ok(result)
        }
        // 拦下时工具体留下的上下文不再交给模型，只有拦下时给的（同 0.12）
        PostExecuteDecision::Block {
            feedback,
            additional_contexts,
        } => {
            content_readable(ctx, &feedback).await?;
            Ok(ToolResult {
                is_error: true,
                contexts: plugin_contexts(ctx, additional_contexts).await?,
                ..ToolResult::with_content(feedback)
            })
        }
        PostExecuteDecision::Failed => Err("the listener did not finish".to_owned()),
    }
}

/// 经工具声明的 `finalizeContent`。失败、超时或换上的内容不对时换成固定的失败文本；等待时这一轮被取消，也不回退到原文。
pub(crate) async fn finalize_content(
    ctx: &Context,
    cancel: &mut watch::Receiver<bool>,
    executor: &Arc<dyn ToolExecutor>,
    exec: &ToolExecution,
    result: ToolResult,
) -> ToolResult {
    let Some(finalizing) = executor.finalize(exec, &result) else {
        return result;
    };
    let finished = if *cancel.borrow() {
        Some(tokio::time::timeout(FINALIZE_GRACE, finalizing).await)
    } else {
        or_cancelled(cancel, tokio::time::timeout(FINALIZE_TIMEOUT, finalizing)).await
    };
    let failure = match finished {
        None => return ToolResult::aborted(true),
        Some(Err(_)) => "timed out".to_owned(),
        Some(Ok(Err(error))) => format!("{error:#}"),
        Some(Ok(Ok(None))) => return result,
        Some(Ok(Ok(Some(content)))) => match content_readable(ctx, &content).await {
            Ok(()) => return ToolResult { content, ..result },
            Err(error) => error,
        },
    };
    tracing::warn!(tool = exec.name, "finalizeContent failed: {failure}");
    ToolResult::finalize_failed()
}

/// 等一个工具卡片视图，等不到（超时、这一轮取消、不是视图的样子、太大）就没有。
pub(crate) async fn view_of(
    cancel: &mut watch::Receiver<bool>,
    presenting: BoxFuture<'static, Option<Value>>,
) -> Option<Value> {
    if *cancel.borrow() {
        return None;
    }
    let waiting = tokio::time::timeout(PRESENT_TIMEOUT, presenting);
    let view = or_cancelled(cancel, waiting).await?.ok()??;
    let shaped = view["card"].is_string()
        && serde_json::to_vec(&view).is_ok_and(|bytes| bytes.len() <= MAX_VIEW_BYTES);
    shaped.then_some(view)
}

/// 待定视图的插件记录。
pub(crate) fn call_view_event(call_id: &str, view: Value) -> Event {
    view_event(CALL_VIEW_RECORD, call_id, view)
}

/// 完成视图的插件记录。
pub(crate) fn result_view_event(call_id: &str, view: Value) -> Event {
    view_event(RESULT_VIEW_RECORD, call_id, view)
}

fn view_event(kind: &str, call_id: &str, view: Value) -> Event {
    let mut event = Event::new(kind, json!({ "callId": call_id, "view": view }));
    event.ignorable = true;
    event
}
