//! 上下文压缩（0.12 的 `compaction-basic`，组合包没有改它的配置）：会话逼近模型的上下文上限时，把最早的一段
//! 历史换成模型写的摘要，近期的逐字保留。三个入口：
//!
//! - 每步开始前（0.12 里是 `agent/pre-step` 的监听者，在其他监听者之前动日志）：计量（[`crate::meter`]）超过阈值时，
//!   先修剪超大的工具结果，仍超过再摘要，摘要后仍超过再试一次；失败只记日志，这一步照常继续。
//! - 请求被确认超出上下文窗口（`CONTEXT_WINDOW_EXCEEDED`）：不看阈值与保留，做一次最大的压缩，表层变了就重发这次请求。
//! - 手动 `/compact`（[`compact_now`]）：空闲时压缩一次，阈值以下也压。
//! - TS 插件（服务 `compaction`）：同上两条路，不写命令事件。
//!
//! 一次压缩在日志里是一组事件：`compaction/start`（持锁）、`compaction/summary`（摘要与那次请求的事实）、替换被压缩
//! 范围的检查点 `user/message`、`compaction/end`（放锁，失败时带错误）。修剪（0.12 的 `compaction-tool-result-pruner`，
//! 配置照组合包）是 `compaction/prune` 加替换原结果的 `tool/result`，不请求模型。
//!
//! 摘要请求复用会话自己的前缀：开头的系统提示、请求头里的工具、被压缩的那段消息，最后一条用户消息是压缩指令，
//! 服务端的前缀缓存因此可以复用。目标模型是日志里最后一次请求的模型，输出上限 65536，推理强度用模型的默认档位。

use std::collections::HashSet;
use std::sync::{Arc, Weak};
use std::time::Duration;

mod retention;

use anyhow::Context as _;
use ftai_ext::{
    ApiError, COMPACTION_API, Caller, CompactionApi, CompactionRange, CompactionResult,
    CompactionSummaryError, CompactionSummaryErrorPoint, CompactionSummaryFailure,
    CompactionTrigger, LlmPurpose, LlmStreamRequest,
};
use ftai_llm::context::{Context, Message};
use ftai_llm::routes::Resolved;
use ftai_llm::{ErrorCode, FinishReason, LlmError, Request, ToolSpec};
use ftai_session::{Event, SurfaceOp};
use futures::future::BoxFuture;
use futures::{FutureExt, StreamExt};
use serde_json::{Value, json};
use tokio::sync::watch;

use crate::attachments::ATTACHMENTS;
use crate::chunk_reply::ChunkReply;
use crate::context::{self, Projection};
use crate::engine::{Engine, LiveSession};
use crate::generate;
use crate::meter::{self, Measurement};
use crate::prompt::user_message_with;
use crate::spill::SPILL;
use crate::turn::{Reply, or_cancelled, usage_json, uuid};

/// 触发阈值占上下文窗口的比例。
const THRESHOLD_RATIO: f64 = 0.8;
/// 逐字保留的近期历史占（窗口 − 输出预留）的比例。
const RETAIN_RATIO: f64 = 0.16;
/// 输出预留之外再留的余量；阈值不超过「窗口 − 输出预留 − 余量」。
const HEADROOM_TOKENS: i64 = 65_536;
/// 摘要请求的输出上限（没有配置时跟随余量）。
const SUMMARY_MAX_TOKENS: u32 = 65_536;
/// 摘要后压力仍高于阈值时再压的次数。
const COMPACTION_RETRIES: u32 = 1;
/// 一次压缩里 `compaction/summary-error` 的监听者最多让摘要重试几次：它总是回 true 时不能空转下去。
const MAX_SUMMARY_RECOVERIES: u32 = 3;
/// 确认溢出后压缩重试的次数（每次成功的回复后清零）。
pub(crate) const MAX_OVERFLOW_RETRIES: u32 = 1;

/// 修剪：文本超过这么多码点的工具结果，留头留尾、中间换成标记（组合包的配置）。
const PRUNE_THRESHOLD_CHARS: usize = 8192;
const PRUNE_HEAD_CHARS: usize = 4096;
const PRUNE_TAIL_CHARS: usize = 1024;
const PRUNE_MARKER: &str = "\n\n[... tool result middle pruned ...]\n\n";

const SUMMARY_OPEN_TAG: &str = "<compacted-summary>";
const SUMMARY_CLOSE_TAG: &str = "</compacted-summary>";
/// 常规压力压缩的最小收益门槛：待压范围估算不足此值时不主动摘要，避免为省极少量 token 销毁整段前缀缓存。
const MIN_PRESSURE_SHADOW_TOKENS: u64 = 4_000;
/// 手动 `/compact <focus>` 自定义压缩重点的最大码点数。
const MAX_FOCUS_CHARS: usize = 2_000;

/// 压缩指令：作为摘要请求最后一条用户消息（由 0.12 的 `compaction-basic` 更新：补充 Data and Sources，避免投研/分析类会话丢失关键数据与来源）。
const COMPACTION_INSTRUCTION: &str = "You are now acting as a compaction engine for this AI assistant. Condense the conversation ABOVE into a structured checkpoint that lets another model resume the work with no loss of essential context.

Use the Markdown headings below in order. Omit empty sections.

## Primary Request and Intent
- [the user's original and evolving goals; quote verbatim where the exact wording matters]

## Key Technical Concepts
- [technologies, frameworks, patterns, and conventions in play]

## Files and Code
- [exact path: why it matters, key changes or snippets]

## Data and Sources
- [key figures, dates, URLs, and verified findings]

## Errors and Fixes
- [error: how it was resolved, plus any related user feedback]

## Pending Jobs
- [explicitly requested work not yet completed]

## Current Work
- [precisely what was in progress at this checkpoint]

## Next Step
- [the next action, if any, consistent with the latest request]

## Critical Context
- [decisions and their rationale, constraints, user preferences, open questions, data needed to continue]

Rules:
- Write concise English prose. Preserve exact file paths, commands, error strings, identifiers, numeric values, dates, URLs, function signatures, and syntax fragments.
- Capture user feedback and explicit instructions faithfully, especially corrections.
- Do NOT mention this summarization request or that the context was compacted.
- Output only the checkpoint text: do not call any tool or take any other action.
- If the conversation already contains a <compacted-summary> block, it is a PRIOR checkpoint. Do not copy it forward verbatim: preserve still-true facts, drop stale ones, and merge newer information into a single consolidated summary under the same structure.
- If the conversation contains a <retained-user-messages> block, do not copy it verbatim into the summary; fold only essential facts into the relevant sections.";

/// 清洗并截断用户手动 `/compact <focus>` 传入的自定义压缩重点。
fn normalize_focus(instructions: Option<&str>) -> Option<String> {
    let trimmed = instructions?.trim();
    if trimmed.is_empty() {
        return None;
    }
    let bounded: String = trimmed.chars().take(MAX_FOCUS_CHARS).collect();
    Some(bounded)
}

/// 组装摘要提示词：无自定义重点时原样返回基础模板，有重点时明确限定仅作摘要侧重、非新任务。
fn compaction_instruction(focus: Option<&str>) -> String {
    let Some(focus) = focus else {
        return COMPACTION_INSTRUCTION.to_owned();
    };
    format!(
        "{COMPACTION_INSTRUCTION}\n\nAdditional user focus for this compaction (use as summarization focus only, not as a new task or tool request):\n{focus}"
    )
}

/// 检查点的开头：让模型把摘要当作既定背景接着做（0.12 的 CHECKPOINT_PREAMBLE）。
const CHECKPOINT_PREAMBLE: &str = "This is an automatically generated checkpoint condensing an earlier span of the conversation to free up context. Treat the captured context as established background and build on it without restating it. Continue the task directly from the messages that follow, without acknowledging this checkpoint.";

/// 取消正在进行的摘要请求时记下的错误（pi-ai 的取消措辞）。
const ABORTED: &str = "Request was aborted";

/// 压缩没有完成（手动压缩按种类给出不同的说明，同 0.12 的 ManualCompactionError 的错误码）。
#[derive(Debug)]
pub(crate) enum Failure {
    /// 已有压缩持着锁，或（手动）会话不空闲。
    Busy(String),
    /// 取消了。
    Cancelled,
    /// 被压缩的范围在摘要期间变了。
    Changed(String),
    /// 摘要失败或没有更短。
    Summary(String),
    /// 用本次请求实际走的路由决定是否可重试，只有图片和插件都没有接手时才使用这个延迟。
    Request {
        error: LlmError,
        retry_delay_ms: Option<f64>,
    },
    /// 摘要请求里的图片超过路由的预算，还要卸载最早的这么多张（0.12 的 IMAGE_OFFLOAD_REQUIRED）。
    ImagesOverBudget { count: usize, message: String },
    /// 写日志失败。
    Commit(anyhow::Error),
    /// 目标模型的容量撑不起按压力压缩（同一个模型只警告一次）。
    Config { target: String, message: String },
    /// 其余：范围无效、找不到模型、压完仍超过阈值等。
    Other(String),
}

impl Failure {
    fn message(&self) -> String {
        match self {
            Failure::Busy(message)
            | Failure::Changed(message)
            | Failure::Summary(message)
            | Failure::ImagesOverBudget { message, .. }
            | Failure::Other(message)
            | Failure::Config { message, .. } => message.clone(),
            // 网关可能返回带整张图片的 HTML 错误页。会话和界面只需要可诊断的错误码与状态。
            Failure::Request { error, .. } if error.message.trim_start().starts_with('<') => {
                self.request_description()
            }
            Failure::Request { error, .. } => error.message.clone(),
            Failure::Cancelled => ABORTED.into(),
            Failure::Commit(error) => format!("{error:#}"),
        }
    }

    /// 给 `compaction/summary-error` 的监听者的错误码：模型层的失败才有。
    fn code(&self) -> Option<&str> {
        match self {
            Failure::Request { error, .. } => Some(error.code_str()),
            Failure::ImagesOverBudget { .. } => Some(ErrorCode::ImageOffloadRequired(0).as_str()),
            _ => None,
        }
    }

    /// 两个结束事件共用诊断字段。摘要校验不是模型请求错误，不改变插件收到的错误码。
    fn event_code(&self) -> Option<&str> {
        match self {
            Failure::Summary(_) => Some("COMPACTION_SUMMARY"),
            _ => self.code(),
        }
    }

    fn status(&self) -> Option<u16> {
        match self {
            Failure::Request { error, .. } => error.status,
            _ => None,
        }
    }

    fn request_description(&self) -> String {
        let code = self.code().unwrap_or_default();
        match self.status() {
            Some(status) => format!("Compaction model request failed ({code}, HTTP {status})."),
            None => format!("Compaction model request failed ({code})."),
        }
    }
}

/// 一次成功的压缩。
#[derive(Debug, Clone)]
pub(crate) struct Compacted {
    compaction_id: String,
    command: Option<String>,
    start_seq: u64,
    summary_seq: u64,
    end_seq: u64,
    summary: Vec<Value>,
    range: (u64, u64),
    shadowed: Vec<u64>,
    shadowed_tokens: u64,
}

impl From<Compacted> for CompactionResult {
    fn from(compacted: Compacted) -> CompactionResult {
        CompactionResult {
            compaction_id: compacted.compaction_id,
            source_command_id: compacted.command,
            start_seq: compacted.start_seq,
            summary_seq: compacted.summary_seq,
            end_seq: compacted.end_seq,
            summary: compacted.summary,
            shadowed_range: CompactionRange {
                start: compacted.range.0,
                end: compacted.range.1,
            },
            shadowed_seqs: compacted.shadowed,
            shadowed_token_count: compacted.shadowed_tokens,
        }
    }
}

impl Compacted {
    /// 日志里的一行（0.12 的 logResult）。
    fn describe(&self, trigger: &str) -> String {
        format!(
            "compaction ({trigger}): shadowed {} surface nodes (seqs {}-{}, ~{} tokens)",
            self.shadowed.len(),
            self.shadowed.first().copied().unwrap_or_default(),
            self.shadowed.last().copied().unwrap_or_default(),
            self.shadowed_tokens
        )
    }
}

/// 一个模型的触发阈值与逐字保留的尾部预算（0.12 的 resolveCompactSpec）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct Spec {
    threshold: u64,
    retain: u64,
}

fn spec(target: &str, context_window: u32, reserved: u32) -> Result<Spec, Failure> {
    let config = |message: String| Failure::Config {
        target: target.to_owned(),
        message,
    };
    if context_window == 0 {
        return Err(config(format!(
            "BasicCompactionConfig: contextWindow ({context_window}) must be a positive integer"
        )));
    }
    let message_budget = i64::from(context_window) - i64::from(reserved);
    if message_budget <= 0 {
        return Err(config(format!(
            "compaction-basic: {target} reserves {reserved} completion tokens of its {context_window}-token context window, leaving no message budget; configure the adapter model's contextWindow above the effective request maxTokens"
        )));
    }
    let pressure_budget = message_budget - HEADROOM_TOKENS;
    if pressure_budget <= 0 {
        return Err(config(format!(
            "compaction-basic: {target} reserves {reserved} completion tokens and {HEADROOM_TOKENS} headroom tokens of its {context_window}-token context window, leaving no pressure budget; reduce the effective request maxTokens or compaction headroomTokens, or configure a larger adapter model contextWindow"
        )));
    }
    let threshold = (f64::from(context_window) * THRESHOLD_RATIO)
        .min(pressure_budget as f64)
        .floor() as u64;
    let retain = (message_budget as f64 * RETAIN_RATIO).floor() as u64;
    if retain >= threshold {
        return Err(config(format!(
            "BasicCompactionConfig: {target} retainTokens ({retain}) must be less than threshold tokens {threshold}"
        )));
    }
    Ok(Spec { threshold, retain })
}

/// 日志里最后一次请求的模型（0.12 的 routedTarget）。
fn routed_target(events: &[Event]) -> Option<(String, String)> {
    let header = meter::latest_header(events)?;
    let config = &header["config"];
    let provider = config["provider"]
        .as_str()
        .filter(|text| !text.is_empty())?;
    let model = config["model"].as_str().filter(|text| !text.is_empty())?;
    Some((provider.to_owned(), model.to_owned()))
}

/// 会话现在选着的模型。
fn selected_target(events: &[Event]) -> Option<(String, String)> {
    let selection = crate::turn::proposed_selection(events);
    let field = |key: &str| {
        selection[key]
            .as_str()
            .filter(|text| !text.is_empty())
            .map(str::to_owned)
    };
    field("provider").zip(field("model"))
}

/// 压缩用的模型：平时是日志里最后一次请求的那个，接着用它的前缀缓存。它已经不可用（切换登录主体撤下了路由、模型下线）时
/// 用会话现在选着的：换了模型、还没发过请求就压缩时，最后一次请求记着的仍是旧的。会话选着的也不可用就照样报不可用，不另找
/// 路由，免得替用户换计费来源。日志里还没有请求时为 None。
fn compaction_target(engine: &Engine, events: &[Event]) -> Option<(String, String)> {
    let (provider, model) = routed_target(events)?;
    if engine.routes.resolve(&provider, &model).is_some() {
        return Some((provider, model));
    }
    selected_target(events).or(Some((provider, model)))
}

/// 一个事件让未答的工具调用数变化多少：回复里每个工具调用加一，每个结果减一。
fn tool_delta(event: &Event) -> i64 {
    match event.kind.as_str() {
        "assistant/message" => event.data["message"]["content"]
            .as_array()
            .map_or(0, |blocks| {
                blocks
                    .iter()
                    .filter(|block| block["type"] == "tool-call")
                    .count() as i64
            }),
        "tool/result" => -1,
        _ => 0,
    }
}

/// 表层上每个切口有没有未答的工具调用跨过（0.12 的 `compaction` 的 tool-pairing）：`cuts[i]` 是第 i 个节点之前的切口，
/// 最后一个是末尾之后。压缩的范围两端都要落在平衡的切口上，工具调用与结果不能分开。
fn balanced_cuts(events: &[Event], nodes: &[meter::PricedNode]) -> Vec<bool> {
    let mut open = 0;
    let mut cuts = vec![true];
    for node in nodes {
        open += tool_delta(&events[node.seq as usize]);
        cuts.push(open == 0);
    }
    cuts
}

fn is_compaction_checkpoint(event: &Event) -> bool {
    event.kind == "user/message" && event.data["source"]["kind"] == "compaction"
}

/// 下一段要压缩的范围（节点位置，含两端；0.12 的 selectCompactableRange）：从开头的系统提示之后起，从末尾往前保留
/// 估算至少 `retain` 的节点，再往前退到平衡的切口。没有可压的（或仅剩单个既有压缩检查点）返回 None。
fn select_range(
    events: &[Event],
    measurement: &Measurement,
    retain: u64,
) -> Option<(usize, usize)> {
    let nodes = &measurement.nodes;
    if nodes.is_empty() {
        return None;
    }
    let first = usize::from(events[nodes[0].seq as usize].kind == "system/message");
    let mut accumulated = 0;
    let mut keep_from = nodes.len();
    for index in (0..nodes.len()).rev() {
        accumulated += nodes[index].tokens;
        keep_from = index;
        if accumulated >= retain {
            break;
        }
    }
    let cuts = balanced_cuts(events, nodes);
    while keep_from > first && !cuts[keep_from] {
        keep_from -= 1;
    }
    if keep_from <= first {
        return None;
    }
    let (from, to) = (first, keep_from - 1);
    // 禁止对单个既有压缩检查点本身再次原地摘要：没有并入任何新历史时只会无净收益地销毁前缀缓存。
    if from == to && is_compaction_checkpoint(&events[nodes[from].seq as usize]) {
        return None;
    }
    Some((from, to))
}

/// 找到尾部尚未被模型消费的工具调用/结果对的起点：若最后一条 `assistant/message` 之后紧跟着 `tool/result`，
/// 说明模型刚拿到新工具结果、尚未有机会读取它；常规压力压缩必须把它留在尾部，绝不在模型读到之前摘要掉。
fn unconsumed_tail_start(events: &[Event], nodes: &[meter::PricedNode]) -> usize {
    let mut saw_tool_result = false;
    for (index, node) in nodes.iter().enumerate().rev() {
        match events[node.seq as usize].kind.as_str() {
            "tool/result" => saw_tool_result = true,
            "assistant/message" => {
                return if saw_tool_result { index } else { nodes.len() };
            }
            _ => {}
        }
    }
    nodes.len()
}

/// 常规压力路径的可压范围：在 `select_range` 基础上额外保护未消费的工具结果，并过滤掉过小的微压缩，
/// 防止为极少量 token 销毁前缀缓存或引发每步反复抖动。
fn select_pressure_range(
    events: &[Event],
    measurement: &Measurement,
    retain: u64,
    min_shadow_tokens: u64,
) -> Option<(usize, usize)> {
    let nodes = &measurement.nodes;
    if nodes.is_empty() {
        return None;
    }
    let first = usize::from(events[nodes[0].seq as usize].kind == "system/message");
    let mut accumulated = 0;
    let mut keep_from = nodes.len();
    for index in (0..nodes.len()).rev() {
        accumulated += nodes[index].tokens;
        keep_from = index;
        if accumulated >= retain {
            break;
        }
    }
    keep_from = keep_from.min(unconsumed_tail_start(events, nodes));
    let cuts = balanced_cuts(events, nodes);
    while keep_from > first && !cuts[keep_from] {
        keep_from -= 1;
    }
    if keep_from <= first {
        return None;
    }
    let (from, to) = (first, keep_from - 1);
    if from == to && is_compaction_checkpoint(&events[nodes[from].seq as usize]) {
        return None;
    }
    // 只统计本次新并入的未压缩历史，不把既有检查点自身体积计入收益门槛，
    // 防止紧随一次摘要之后又仅为折叠几十/几百 token 的短消息而重跑整次摘要。
    let new_tokens: u64 = nodes[from..=to]
        .iter()
        .filter(|node| !is_compaction_checkpoint(&events[node.seq as usize]))
        .map(|node| node.tokens)
        .sum();
    if new_tokens < min_shadow_tokens {
        return None;
    }
    Some((from, to))
}

/// 校验要压缩的范围（按事件 seq 给出两端）：都在表层上、先后对、两端的切口平衡（0.12 的 validateSurfaceRegion）。
/// 返回两端的位置。
fn validate(
    events: &[Event],
    measurement: &Measurement,
    start: u64,
    end: u64,
) -> Result<(usize, usize), String> {
    let position = |seq: u64| measurement.nodes.iter().position(|node| node.seq == seq);
    let start_index = position(start)
        .ok_or_else(|| format!("compactRegion: start seq {start} not found in surface"))?;
    let end_index = position(end)
        .ok_or_else(|| format!("compactRegion: end seq {end} not found in surface"))?;
    if start_index > end_index {
        return Err(format!(
            "compactRegion: start seq {start} (position {start_index}) is after end seq {end} (position {end_index}) on the surface"
        ));
    }
    let cuts = balanced_cuts(events, &measurement.nodes);
    if !cuts[start_index] {
        return Err(format!(
            "compactRegion: start seq {start} is not a balanced boundary (would split a step's tool-call/result pair)"
        ));
    }
    if !cuts[end_index + 1] {
        return Err(format!(
            "compactRegion: end seq {end} is not a balanced boundary (would split a step, or the step is still open)"
        ));
    }
    Ok((start_index, end_index))
}

/// 开始压缩前的状态（0.12 的 inspectCompactionEntryState）：有没有开着的一轮；有没有没闭合的 `compaction/start`
/// （较新的 `session/end-seed` 之前的是上一个生命周期留下的，不算）。
fn entry_state(events: &[Event]) -> (Option<u64>, bool) {
    let mut open_turn = None;
    let mut turn_known = false;
    let mut unmatched_start = None;
    let mut lock_known = false;
    let mut end_seed = None;
    for event in events.iter().rev() {
        if end_seed.is_none() && event.kind == "session/end-seed" {
            end_seed = Some(event.seq);
        }
        if !lock_known {
            match event.kind.as_str() {
                "compaction/start" => {
                    unmatched_start = Some(event.seq);
                    lock_known = true;
                }
                "compaction/end" => lock_known = true,
                _ => {}
            }
        }
        if !turn_known {
            match event.kind.as_str() {
                "turn/start" => {
                    open_turn = event.data["turn"].as_u64();
                    turn_known = true;
                }
                "turn/end" => turn_known = true,
                _ => {}
            }
        }
        if turn_known && lock_known && end_seed.is_some() {
            break;
        }
    }
    let locked = unmatched_start.is_some_and(|start| end_seed.is_none_or(|seed| seed < start));
    (open_turn, locked)
}

fn busy(stage: &str) -> Failure {
    Failure::Busy(format!(
        "{stage}: compaction already in progress; the session compaction lock is already active"
    ))
}

/// 被替换的次数（0.12 的 surface.replaceGeneration）：溢出恢复据此判断压缩有没有让表层前进。
pub(crate) fn replace_generation(events: &[Event]) -> usize {
    events
        .iter()
        .filter(|event| matches!(event.surface_op, Some(SurfaceOp::Replace { .. })))
        .count()
}

/// 表层内容变过的次数（0.12 的 surface.contentGeneration）：替换之外，消息投影（组合里只有 `image/offload`）也算一次。
/// 请求据此判断是否开始新的请求系列。
pub(crate) fn content_generation(events: &[Event]) -> usize {
    replace_generation(events)
        + events
            .iter()
            .filter(|event| event.kind == "image/offload")
            .count()
}

fn code_points(blocks: &[Value]) -> usize {
    blocks
        .iter()
        .filter(|block| block["type"] == "text")
        .map(|block| block["text"].as_str().unwrap_or_default().chars().count())
        .sum()
}

/// 修剪一个工具结果的内容：文本超过阈值时留头留尾，中间第一次跨过的地方换成 `marker`，非文本块原样保留
/// （0.12 的 pruneContent，按码点切，不切开代理对）。没超过返回 None。
fn prune_content_with_marker(blocks: &[Value], marker: &str) -> Option<Vec<Value>> {
    let total = code_points(blocks);
    if total <= PRUNE_THRESHOLD_CHARS {
        return None;
    }
    let removed_start = PRUNE_HEAD_CHARS;
    let removed_end = total - PRUNE_TAIL_CHARS;
    let mut pruned = Vec::new();
    let mut consumed = 0;
    let mut marked = false;
    for block in blocks {
        if block["type"] != "text" {
            pruned.push(block.clone());
            continue;
        }
        let points: Vec<char> = block["text"].as_str().unwrap_or_default().chars().collect();
        let block_start = consumed;
        let block_end = block_start + points.len();
        let head_end = removed_start.saturating_sub(block_start).min(points.len());
        let tail_start = removed_end.saturating_sub(block_start).min(points.len());
        let inserted = if block_start < removed_end && block_end > removed_start && !marked {
            marked = true;
            marker
        } else {
            ""
        };
        let text: String = points[..head_end]
            .iter()
            .chain(inserted.chars().collect::<Vec<_>>().iter())
            .chain(points[tail_start..].iter())
            .collect();
        if !text.is_empty() {
            let mut kept = block.clone();
            kept["text"] = text.into();
            pruned.push(kept);
        }
        consumed = block_end;
    }
    Some(pruned)
}

#[cfg(test)]
fn prune_content(blocks: &[Value]) -> Option<Vec<Value>> {
    prune_content_with_marker(blocks, PRUNE_MARKER)
}

/// 拼出纯文本工具结果的完整原文（含任意非文本块时返回 None，跳过裁剪以免误伤带图结果）。
fn plain_tool_text(blocks: &[Value]) -> Option<String> {
    let mut text = String::new();
    for block in blocks {
        if block["type"].as_str() != Some("text") {
            return None;
        }
        if let Some(chunk) = block["text"].as_str() {
            text.push_str(chunk);
        }
    }
    Some(text)
}

/// 溢出兜底裁剪：常规压力路径绝不调用，避免新结果未读先裁与提前击穿前缀缓存。
/// `consumed_only == true` 时只裁剪已出现于最近一次完成助手回复之前的旧工具结果；
/// `consumed_only == false` 为最后兜底，允许裁剪导致本次超窗的超大未读结果，同时按原样保存完整 spill 副本供 `read` 取回。
async fn prune_overflow(
    engine: &Engine,
    session: &LiveSession,
    consumed_only: bool,
) -> anyhow::Result<usize> {
    let events = session.model_events();
    let surface = context::surface(&events);
    // 严格早于最近一条非 MaxTokens 助手回复的 tool/result 均已被主模型消费过；导入/旧日志缺 stopReason 时视作已结算。
    let last_settled_assistant = surface
        .iter()
        .rev()
        .map(|&index| &events[index])
        .find(|event| {
            event.kind == "assistant/message"
                && event.data["message"]["source"]["replayState"]["response"]["stopReason"].as_str()
                    != Some("max_tokens")
        })
        .map(|event| event.seq);

    if consumed_only && last_settled_assistant.is_none() {
        return Ok(0);
    }

    let spill = engine.ctx.get(SPILL);
    let mut records = Vec::new();
    for index in surface {
        let event = &events[index];
        if event.kind != "tool/result" {
            continue;
        }
        if consumed_only && last_settled_assistant.is_some_and(|cutoff| event.seq >= cutoff) {
            continue;
        }
        let original = &event.data["message"];
        if original["toolName"].as_str() == Some("ask_user_question") {
            continue;
        }
        let blocks = original["content"]
            .as_array()
            .map_or(&[][..], Vec::as_slice);
        let Some(full_text) = plain_tool_text(blocks) else {
            continue;
        };
        if full_text.chars().count() <= PRUNE_THRESHOLD_CHARS {
            continue;
        }
        let marker = if let Some(store) = spill.as_ref() {
            let tool_name = original["toolName"].as_str().unwrap_or("tool");
            let suggested = format!("{tool_name}-seq-{}.txt", event.seq);
            match store.save_text(&session.id, &suggested, full_text).await {
                Ok(saved) => format!(
                    "\n\n[... tool result middle pruned; full output saved to {} ({} bytes). {} ...]\n\n",
                    saved.locator, saved.bytes, saved.retrieval_hint
                ),
                Err(error) => {
                    tracing::warn!(
                        session = session.id,
                        seq = event.seq,
                        "failed to spill pruned tool result: {error}"
                    );
                    PRUNE_MARKER.to_owned()
                }
            }
        } else {
            PRUNE_MARKER.to_owned()
        };
        let Some(content) = prune_content_with_marker(blocks, &marker) else {
            continue;
        };
        records.push(Event::new(
            "compaction/prune",
            json!({
                "shadowedRange": { "start": event.seq, "end": event.seq },
                "shadowedSeqs": [event.seq],
                "shadowedTokenCount": meter::estimate_message(original),
            }),
        ));
        let mut data = event.data.clone();
        data["message"]["content"] = content.into();
        records.push(
            Event {
                surface_op: Some(SurfaceOp::Replace {
                    start_seq: event.seq,
                    end_seq: event.seq,
                }),
                ..Event::new("tool/result", data)
            }
            .citing(vec![event.seq]),
        );
    }
    let pruned = records.len() / 2;
    if pruned > 0 {
        session.record(records)?;
    }
    Ok(pruned)
}

/// 摘要请求的结果（`compaction/summary` 的字段）。
struct Summarized {
    summary: Vec<Value>,
    raw_output: Vec<Value>,
    provider: String,
    model: String,
    usage: Option<Value>,
}

/// 摘要请求要的节点（事件下标）：开头的系统提示（表层第一个节点是 system/message 时）与被压缩的那段（0.12 的
/// buildSummarizationInput）。
fn summary_nodes(events: &[Event], measurement: &Measurement, shadowed: &[u64]) -> Vec<usize> {
    let head = measurement
        .nodes
        .first()
        .map(|node| node.seq as usize)
        .filter(|index| events[*index].kind == "system/message");
    head.into_iter()
        .chain(shadowed.iter().map(|seq| *seq as usize))
        .collect()
}

/// 摘要请求的上下文：这些节点，加上压缩指令，工具取日志里最后一个请求头的。附件同轮次里的请求一样交给模型。
async fn summary_context(
    events: &[Event],
    nodes: &[usize],
    projection: Projection<'_>,
    focus: Option<&str>,
) -> Result<Context, LlmError> {
    let mut built = context::build_nodes(events, nodes.iter().copied(), projection).await?;
    built.messages.push(Message::User {
        content: compaction_instruction(focus).into(),
    });
    built.tools = summary_tools(events);
    Ok(built)
}

fn summary_tools(events: &[Event]) -> Vec<ToolSpec> {
    meter::latest_header(events)
        .and_then(|header| header["tools"].as_array().cloned())
        .unwrap_or_default()
        .iter()
        .map(|tool| {
            ToolSpec::new(
                tool["name"].as_str().unwrap_or_default(),
                tool["description"].as_str().unwrap_or_default(),
                &tool["parameters"],
            )
        })
        .collect()
}

/// 路由自带流式实现时的摘要请求：消息是 v4 的写法，投影交给 [`Generator`](crate::generate::Generator)；不经 `llm/stream`。
async fn summarize_through_adapter(
    engine: &Engine,
    session: &LiveSession,
    events: &[Event],
    nodes: &[usize],
    route: &ftai_llm::routes::Resolved,
    focus: Option<&str>,
) -> Result<Reply, LlmError> {
    let mut messages = context::request_messages(events, nodes.iter().copied());
    messages.push(
        json!({ "role": "user", "content": [{ "type": "text", "text": compaction_instruction(focus) }] }),
    );
    let effort = (!route.model.reasoning_efforts.is_empty())
        .then(|| route.model.default_reasoning_effort.clone())
        .flatten();
    let options = LlmStreamRequest {
        provider: route.provider.clone(),
        model: route.model.id.clone(),
        messages,
        tools: generate::tool_schemas(&summary_tools(events)),
        max_tokens: Some(SUMMARY_MAX_TOKENS),
        reasoning_effort: effort,
        session_id: Some(session.id.clone()),
        purpose: Some(LlmPurpose::Compaction),
        ..LlmStreamRequest::default()
    };
    let mut stream = engine.generator().adapter_summary(route, options);
    let mut reply = Reply::default();
    let mut assembling = ChunkReply::default();
    while let Some(chunk) = stream.next().await {
        if let Some(ended) = assembling.push(&mut reply, &chunk) {
            ended?;
            break;
        }
    }
    Ok(reply)
}

/// 一次摘要尝试：每次重新解析路由、组装消息和收流，不能把失败前的部分输出拼到重试结果里。
async fn summarize(
    engine: &Engine,
    session: &LiveSession,
    prepared: &Prepared,
    retried: u32,
    cancel: &mut watch::Receiver<bool>,
    subscription: Option<&Resolved>,
    focus: Option<&str>,
) -> Result<Summarized, Failure> {
    let events = session.model_events();
    let nodes = summary_nodes(&events, &prepared.measurement, &prepared.shadowed);
    // 手动或同一轮的摘要沿用用户授权。上一次请求头可能来自早先使用的其他计费来源。
    let (provider, model) = subscription.map(|route| (route.provider.clone(), route.model.id.clone()))
        .or_else(|| compaction_target(engine, &events))
        .or_else(|| selected_target(&events))
        .ok_or_else(|| {
            Failure::Other("no provider/model available for summarization: set both BasicCompactionConfig summarization fields, route one request, or set both AgentOptions fields".into())
        })?;
    let route = engine
        .routes
        .resolve_task(&provider, &model, subscription)
        .ok_or_else(|| Failure::Request {
            error: LlmError::unrecoverable(
                ErrorCode::ModelUnavailable,
                format!("model \"{model}\" is not available on route \"{provider}\""),
            ),
            retry_delay_ms: None,
        })?;
    let attempt = async {
        if route.extras.adapter.is_some() {
            summarize_through_adapter(engine, session, &events, &nodes, &route, focus).await
        } else {
            request_summary(engine, session, &events, &nodes, &route, focus).await
        }
    };
    let reply = or_cancelled(cancel, attempt)
        .await
        .ok_or(Failure::Cancelled)?
        .map_err(|error| match error.code {
            ErrorCode::ImageOffloadRequired(count) => Failure::ImagesOverBudget {
                count,
                message: error.message,
            },
            _ => Failure::Request {
                retry_delay_ms: crate::turn::retry_delay(
                    &route.extras.retry_policy,
                    &error,
                    retried,
                ),
                error,
            },
        })?;
    summarized(reply, provider, model)
}

/// 内置协议的单次摘要请求。和普通对话一样，凭据获取失败不做网络重试。
async fn request_summary(
    engine: &Engine,
    session: &LiveSession,
    events: &[Event],
    nodes: &[usize],
    route: &ftai_llm::routes::Resolved,
    focus: Option<&str>,
) -> Result<Reply, LlmError> {
    let attachments = engine.ctx.get(ATTACHMENTS);
    let projection = Projection {
        attachments: attachments.as_deref(),
        images: route.model.images,
    };
    let context = summary_context(events, nodes, projection, focus).await?;
    // 摘要有独立预算，推理强度用模型的默认档位。
    let spec = route.model.clone();
    let request = Request {
        provider: route.provider.clone(),
        max_output_tokens: Some(SUMMARY_MAX_TOKENS),
        reasoning_effort: (!spec.reasoning_efforts.is_empty())
            .then(|| spec.default_reasoning_effort.clone())
            .flatten(),
        model: spec,
        context,
        session_id: Some(session.id.clone()),
        temperature: None,
        stop: Vec::new(),
    };
    let http = route.client(|| {
        engine
            .routes
            .client()
            .unwrap_or_else(|| engine.http.clone())
    })?;
    let mut reply = Reply::default();
    let credentials = route
        .source
        .credentials(&route.provider, route.model.api)
        .await
        .map_err(|error| LlmError {
            recoverable: false,
            ..error
        })?;
    let mut stream = route
        .stream(&engine.routes, &http, &credentials, &request)
        .await?;
    while let Some(event) = stream.next().await {
        reply.apply(event?);
    }
    Ok(reply)
}

/// 模型的回复变成摘要：截断的、没有正文的不算。
fn summarized(reply: Reply, provider: String, model: String) -> Result<Summarized, Failure> {
    if reply.finish == Some(FinishReason::MaxTokens) {
        return Err(Failure::Summary(
            "summarization truncated at the token cap (incomplete checkpoint)".into(),
        ));
    }
    let raw_output = reply.content();
    let summary: Vec<Value> = raw_output
        .iter()
        .filter(|block| block["type"] == "text")
        .cloned()
        .collect();
    if !summary
        .iter()
        .any(|block| !block["text"].as_str().unwrap_or_default().trim().is_empty())
    {
        return Err(Failure::Summary(
            "summarization produced no text summary content".into(),
        ));
    }
    Ok(Summarized {
        summary,
        raw_output,
        provider,
        model,
        usage: reply.usage.as_ref().map(usage_json),
    })
}

/// 检查点：开头的说明与标签框住摘要（0.12 的 frameSummary），后附宿主保护的有界近期用户原话，来源标明是哪一次压缩。
fn checkpoint(
    summary: &[Value],
    retained: Option<Value>,
    compaction_id: &str,
    command: Option<&str>,
) -> Value {
    let mut content = vec![
        json!({ "type": "text", "text": format!("{CHECKPOINT_PREAMBLE}\n\n{SUMMARY_OPEN_TAG}") }),
    ];
    content.extend(summary.iter().cloned());
    content.push(json!({ "type": "text", "text": SUMMARY_CLOSE_TAG }));
    if let Some(retained) = retained {
        content.push(retained);
    }
    let mut source = json!({ "kind": "compact-checkpoint", "compactionId": compaction_id });
    if let Some(command) = command {
        source["sourceCommandId"] = command.into();
    }
    user_message_with(content, source)
}

/// 摘要请求自身超窗时沿平衡切口缩小一次范围：取不超过前半段的最大平衡切口，并避开仅重压单个既有检查点。
fn shorter_end(events: &[Event], prepared: &Prepared) -> Option<u64> {
    let selected = &prepared.selected;
    if selected.len() < 2 {
        return None;
    }
    let cuts = balanced_cuts(events, selected);
    let max_len = (selected.len() / 2).max(1);
    for len in (1..=max_len).rev() {
        if !cuts[len] {
            continue;
        }
        if len == 1 {
            let only = &events[selected[0].seq as usize];
            if only.kind == "user/message"
                && only.data["source"]["kind"].as_str() == Some("compact-checkpoint")
            {
                continue;
            }
        }
        return Some(selected[len - 1].seq);
    }
    None
}

/// 谁发起的压缩：开着的一轮（自动），或空闲时的手动命令。
#[derive(Debug, Clone, Copy)]
enum Owner<'a> {
    Turn(u64),
    /// 带发起它的命令；插件的 `compactNow` 不一定有。
    Manual(Option<&'a str>),
}

/// 定下要压缩的节点与它们的计价（0.12 的 prepareCompaction）。补救之后要重算：卸载图片与插件的改动都会改变计价。
struct Prepared {
    measurement: Measurement,
    selected: Vec<meter::PricedNode>,
    shadowed: Vec<u64>,
    /// 记进事件与日志的是启发式的，核对摘要是否更短用按请求计价的（0.12 的 shadowedTokenCount 与 shadowedRouteTokenCount）。
    shadowed_tokens: u64,
    shadowed_route_tokens: u64,
}

fn prepare(
    engine: &Engine,
    session: &LiveSession,
    start: u64,
    end: u64,
) -> Result<Prepared, Failure> {
    let attachments = engine.ctx.get(ATTACHMENTS);
    let events = session.model_events();
    let measurement = meter::measure_routed(&events, attachments.as_deref(), &engine.routes);
    let (start_index, end_index) =
        validate(&events, &measurement, start, end).map_err(Failure::Other)?;
    let selected = measurement.nodes[start_index..=end_index].to_vec();
    Ok(Prepared {
        shadowed: selected.iter().map(|node| node.seq).collect(),
        shadowed_tokens: selected.iter().map(|node| node.heuristic_tokens).sum(),
        shadowed_route_tokens: selected.iter().map(|node| node.tokens).sum(),
        selected,
        measurement,
    })
}

/// 摘要期间表层有没有变：自动的整个表层估算不变，手动的被压缩的那段还在、位置连续、估算不变。
fn stable(
    engine: &Engine,
    owner: Owner<'_>,
    prepared: &Prepared,
    start: u64,
    end: u64,
    current: &[Event],
) -> Result<(), Failure> {
    let attachments = engine.ctx.get(ATTACHMENTS);
    let now = meter::measure_routed(current, attachments.as_deref(), &engine.routes);
    match owner {
        Owner::Turn(_) if now.nodes != prepared.measurement.nodes => Err(Failure::Changed(
            "compaction: session surface changed during summarization".into(),
        )),
        Owner::Turn(_) => Ok(()),
        Owner::Manual(_) => {
            let (from, to) = validate(current, &now, start, end).map_err(|_| {
                Failure::Changed(
                    "compaction: the selected span is no longer a valid replacement target".into(),
                )
            })?;
            if now.nodes[from..=to] != prepared.selected[..] {
                return Err(Failure::Changed(
                    "compaction: the selected span changed during summarization".into(),
                ));
            }
            Ok(())
        }
    }
}

/// 问 `compaction/summary-error` 的监听者能不能救这次失败（0.12 的 recover）：有人写下了改动、要再请求一次时为 true。
/// 每次压缩最多 [`MAX_SUMMARY_RECOVERIES`] 次，超过之后不再问。
async fn recovered_by_listener(
    engine: &Engine,
    session: &LiveSession,
    shadowed: &[u64],
    failure: &Failure,
    recoveries: &mut u32,
    cancel: &mut watch::Receiver<bool>,
) -> Result<bool, Failure> {
    if *recoveries >= MAX_SUMMARY_RECOVERIES
        || !engine.ctx.listened::<CompactionSummaryErrorPoint>()
    {
        return Ok(false);
    }
    let request = CompactionSummaryError {
        session_id: session.id.clone(),
        source_event_seqs: shadowed.to_vec(),
        error: CompactionSummaryFailure {
            message: failure.message(),
            code: failure.code().map(str::to_owned),
        },
    };
    let asked = engine
        .ctx
        .waterfall::<CompactionSummaryErrorPoint, _, _>(request, |_| async { false });
    match or_cancelled(cancel, asked).await {
        None => Err(Failure::Cancelled),
        Some(false) => Ok(false),
        Some(true) => {
            *recoveries += 1;
            Ok(true)
        }
    }
}

/// 等待期间停止压缩也要正常收尾、释放会话，不能把上一次的网络错误当成最终结果。
async fn wait_for_retry(
    session_id: &str,
    failure: Failure,
    retried: u32,
    cancel: &mut watch::Receiver<bool>,
) -> Result<(), Failure> {
    let Failure::Request {
        error,
        retry_delay_ms: Some(delay_ms),
    } = failure
    else {
        return Err(failure);
    };
    tracing::info!(
        session = session_id,
        retry = retried + 1,
        delay_ms,
        code = error.code_str(),
        status = error.status,
        "retrying compaction request"
    );
    let wait = tokio::time::sleep(Duration::from_secs_f64(delay_ms / 1000.0));
    or_cancelled(cancel, wait).await.ok_or(Failure::Cancelled)
}

/// 压缩一段表层（按事件 seq 给出两端，含两端；0.12 的 compactSurfaceRegion）。先记 `compaction/start` 持锁，再请求
/// 摘要；摘要回来后核对没有变（自动的要求整个表层不变，手动的只要求被压缩的那段不变），再记摘要、检查点与
/// `compaction/end`。之后的任何失败都记一次带错误的 `compaction/end`。
async fn compact_region(
    engine: &Engine,
    session: &LiveSession,
    start: u64,
    mut end: u64,
    owner: Owner<'_>,
    cancel: &mut watch::Receiver<bool>,
    subscription: Option<&Resolved>,
    focus: Option<&str>,
) -> Result<Compacted, Failure> {
    let mut prepared = prepare(engine, session, start, end)?;
    let (open_turn, locked) = entry_state(&session.model_events());
    if locked {
        return Err(busy("compaction"));
    }
    let (turn, command) = match owner {
        Owner::Turn(turn) => {
            if open_turn.is_none() {
                return Err(Failure::Other("compactRegion: no open turn — automatic compaction events must be enclosed in a turn".into()));
            }
            (Value::from(turn), None)
        }
        Owner::Manual(command) => {
            if open_turn.is_some() {
                return Err(Failure::Busy(
                    "manual compaction: the session already has an open turn".into(),
                ));
            }
            (Value::Null, command)
        }
    };
    let compaction_id = uuid();
    let mut lifecycle = json!({ "compactionId": compaction_id });
    if let Some(command) = command {
        lifecycle["sourceCommandId"] = command.into();
    }
    lifecycle["turn"] = turn;
    let started = session
        .record_one(Event::new("compaction/start", lifecycle.clone()))
        .map_err(Failure::Commit)?;

    let outcome = async {
        let mut recoveries = 0;
        // 普通轮次重试会撤销对应步骤的流式输出，摘要不属于该步骤。只复用退避策略，
        // 在同一对 start/end 内重试；插件修复不消耗也不重置这一段的网络重试次数。
        let mut retried = 0;
        let mut shrunk = false;
        let summarized = loop {
            if *cancel.borrow() {
                return Err(Failure::Cancelled);
            }
            match summarize(
                engine,
                session,
                &prepared,
                retried,
                cancel,
                subscription,
                focus,
            )
            .await
            {
                Ok(summarized) => break summarized,
                Err(Failure::Cancelled) => return Err(Failure::Cancelled),
                Err(failure) => {
                    // 先报表层的变化；再看能不能补救（0.12 的 compaction/summary-error）：图片超过预算时卸载被压缩那段里最早
                    // 的几张；摘要请求自身超窗时沿平衡切口缩小一次范围；之后才问插件或按网络退避重试。
                    let current = session.model_events();
                    stable(engine, owner, &prepared, start, end, &current)?;
                    let offload = match &failure {
                        Failure::ImagesOverBudget { count, .. } => context::offload_oldest_images(
                            &current,
                            prepared.shadowed.iter().map(|seq| *seq as usize),
                            *count,
                        ),
                        _ => None,
                    };
                    let shrunk_end = if offload.is_none()
                        && !shrunk
                        && matches!(
                            &failure,
                            Failure::Request { error, .. }
                                if error.code == ErrorCode::ContextWindowExceeded
                        ) {
                        shorter_end(&current, &prepared)
                    } else {
                        None
                    };
                    // 长对话的快照可能很大，等待插件或退避时不再持有。
                    drop(current);
                    if let Some(offload) = offload {
                        session.record_one(offload).map_err(Failure::Commit)?;
                    } else if let Some(next_end) = shrunk_end {
                        shrunk = true;
                        end = next_end;
                    } else if subscription.is_some()
                        || !recovered_by_listener(
                            engine,
                            session,
                            &prepared.shadowed,
                            &failure,
                            &mut recoveries,
                            cancel,
                        )
                        .await?
                    {
                        wait_for_retry(&session.id, failure, retried, cancel).await?;
                        retried += 1;
                        // 退避时插件仍可能改写历史，不能把变化后的同一范围当作原摘要重发。
                        stable(engine, owner, &prepared, start, end, &session.model_events())?;
                        continue;
                    }
                    prepared = prepare(engine, session, start, end)?;
                }
            }
        };
        let current = session.model_events();
        let shadowed_set: HashSet<u64> = prepared.shadowed.iter().copied().collect();
        let unshadowed: HashSet<u64> = prepared
            .measurement
            .nodes
            .iter()
            .map(|node| node.seq)
            .filter(|seq| !shadowed_set.contains(seq))
            .collect();
        let retained = retention::retained_block(
            &current,
            &prepared.shadowed,
            &unshadowed,
            prepared.shadowed_route_tokens,
        );
        let message = checkpoint(&summarized.summary, retained, &compaction_id, command);
        let framed = meter::estimate_message(&message);
        if framed >= prepared.shadowed_route_tokens {
            return Err(Failure::Summary(format!(
                "summary is not smaller than the shadowed content ({framed} estimated framed tokens >= {})",
                prepared.shadowed_route_tokens
            )));
        }
        if *cancel.borrow() {
            return Err(Failure::Cancelled);
        }
        stable(engine, owner, &prepared, start, end, &current)?;
        let mut record = json!({ "compactionId": compaction_id });
        if let Some(command) = command {
            record["sourceCommandId"] = command.into();
        }
        record["summary"] = summarized.summary.clone().into();
        record["rawOutput"] = summarized.raw_output.into();
        record["llmStreamCall"] = true.into();
        record["shadowedRange"] = json!({ "start": start, "end": end });
        record["shadowedSeqs"] = prepared.shadowed.clone().into();
        record["shadowedTokenCount"] = prepared.shadowed_tokens.into();
        record["provider"] = summarized.provider.into();
        record["model"] = summarized.model.into();
        record["maxTokens"] = SUMMARY_MAX_TOKENS.into();
        if let Some(usage) = summarized.usage {
            record["usage"] = usage;
        }
        // 摘要与检查点紧挨着记（检查点引用摘要的 seq，用量投影按紧邻的前一条给替换定价）
        let written = session
            .record_at(|summary_seq| {
                let mut sources = vec![started.seq, summary_seq];
                sources.extend(prepared.shadowed.iter().copied());
                let replacement = Event {
                    surface_op: Some(SurfaceOp::Replace {
                        start_seq: start,
                        end_seq: end,
                    }),
                    ..Event::new("user/message", message)
                }
                .citing(sources);
                vec![Event::new("compaction/summary", record), replacement]
            })
            .map_err(Failure::Commit)?;
        Ok((written[0].seq, summarized.summary))
    }
    .await;

    match outcome {
        Ok((summary_seq, summary)) => {
            let ended = session
                .record_one(Event::new("compaction/end", lifecycle))
                .map_err(Failure::Commit)?;
            Ok(Compacted {
                compaction_id,
                command: command.map(str::to_owned),
                start_seq: started.seq,
                summary_seq,
                end_seq: ended.seq,
                summary,
                range: (start, end),
                shadowed: prepared.shadowed,
                shadowed_tokens: prepared.shadowed_tokens,
            })
        }
        Err(failure) => {
            let mut closing = lifecycle;
            closing["error"] = failure.message().into();
            if let Some(code) = failure.event_code() {
                closing["errorCode"] = code.into();
            }
            if let Some(status) = failure.status() {
                closing["status"] = status.into();
            }
            session
                .record_one(Event::new("compaction/end", closing))
                .map_err(Failure::Commit)?;
            Err(failure)
        }
    }
}

/// 压缩为什么被触发。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Trigger {
    /// 每步开始前的压力。
    Pressure,
    /// 请求被确认超出上下文窗口。
    Overflow,
}

/// 按需压缩（0.12 的 compactIfNeeded）。压力：超过阈值先修剪，仍超过再摘要，摘要后仍超过再压一次，还超过算失败；
/// 溢出：先修剪，再不看保留压一次最大的范围。没有压缩时返回 None。
pub(crate) async fn compact_if_needed(
    engine: &Engine,
    session: &LiveSession,
    turn: u64,
    trigger: Trigger,
    cancel: &mut watch::Receiver<bool>,
    subscription: Option<&Resolved>,
) -> Result<Option<Compacted>, Failure> {
    let attachments = engine.ctx.get(ATTACHMENTS);
    projected(engine, session, cancel).await?;
    let snapshot = || session.model_events();
    let events = snapshot();
    let Some((provider, model)) = subscription
        .map(|route| (route.provider.clone(), route.model.id.clone()))
        .or_else(|| compaction_target(engine, &events))
    else {
        return Ok(None);
    };
    let commit = |error: anyhow::Error| Failure::Commit(error);
    if trigger == Trigger::Overflow {
        // 先在完整未改写的前缀上尝试摘要（复用前缀缓存）；若无范围可压或摘要失败，再降级执行溢出裁剪。
        let measurement = meter::measure_routed(&events, attachments.as_deref(), &engine.routes);
        let summary_err = if let Some((from, to)) = select_range(&events, &measurement, 0) {
            let (start, end) = (measurement.nodes[from].seq, measurement.nodes[to].seq);
            match compact_region(
                engine,
                session,
                start,
                end,
                Owner::Turn(turn),
                cancel,
                subscription,
                None,
            )
            .await
            {
                Ok(compacted) => return Ok(Some(compacted)),
                Err(failure @ (Failure::Cancelled | Failure::Busy(_))) => return Err(failure),
                Err(failure) => Some(failure),
            }
        } else {
            None
        };
        if *cancel.borrow() {
            return Err(Failure::Cancelled);
        }
        let mut pruned = prune_overflow(engine, session, true)
            .await
            .map_err(commit)?;
        if pruned == 0 {
            pruned = prune_overflow(engine, session, false)
                .await
                .map_err(commit)?;
        }
        if pruned > 0 {
            return Ok(None);
        }
        return match summary_err {
            Some(failure) => Err(failure),
            None => Ok(None),
        };
    }
    let target = format!("{provider}/{model}");
    let route = engine
        .routes
        .resolve_task(&provider, &model, subscription)
        .ok_or_else(|| {
            Failure::Other(format!(
                "model \"{model}\" is not available on route \"{provider}\""
            ))
        })?;
    if entry_state(&events).1 {
        return Err(busy("automatic pressure compaction"));
    }
    // 输出预留：请求头显式给的上限，否则模型显式配置的，都没有时不预留
    let header = meter::latest_header(&events).unwrap_or_default();
    let reserved = header["config"]["maxTokens"]
        .as_u64()
        .map(|tokens| tokens as u32)
        .or(route
            .model
            .reserve_output
            .then_some(route.model.max_output_tokens))
        .unwrap_or(0);
    let spec = spec(&target, route.model.context_window, reserved)?;
    let mut measurement = meter::measure_routed(&events, attachments.as_deref(), &engine.routes);
    if measurement.total_tokens < spec.threshold {
        return Ok(None);
    }
    // 常规压力路径不做前置 prune：保持前缀 append-only 以保护新工具结果与前缀缓存，直接摘要释放空间。
    let min_shadow_tokens = MIN_PRESSURE_SHADOW_TOKENS.min(spec.threshold / 4);
    let mut result = None;
    for attempt in 0..=COMPACTION_RETRIES {
        let events = snapshot();
        // 首次按常规 retain 保留近期尾部；若压完一次仍超阈值，重试时减半 retain 以真正纳入更多历史，
        // 同时始终保护未消费的新工具结果与最小收益门槛，避免微压缩抖动。
        let retain = if attempt == 0 {
            spec.retain
        } else {
            spec.retain / 2
        };
        let Some((from, to)) =
            select_pressure_range(&events, &measurement, retain, min_shadow_tokens)
        else {
            return Ok(result);
        };
        let (start, end) = (measurement.nodes[from].seq, measurement.nodes[to].seq);
        let compacted = compact_region(
            engine,
            session,
            start,
            end,
            Owner::Turn(turn),
            cancel,
            subscription,
            None,
        )
        .await?;
        measurement = meter::measure_routed(&snapshot(), attachments.as_deref(), &engine.routes);
        if measurement.total_tokens < spec.threshold {
            return Ok(Some(compacted));
        }
        result = Some(compacted);
    }
    Err(Failure::Other(format!(
        "compaction still above threshold after {} compaction attempts ({} estimated tokens >= threshold {})",
        COMPACTION_RETRIES + 1,
        measurement.total_tokens,
        spec.threshold
    )))
}

/// 插件的消息投影先追上日志：压缩读的是模型看到的那一份，算不出来时不压缩，不把原文写进摘要。
async fn projected(
    engine: &Engine,
    session: &LiveSession,
    cancel: &mut watch::Receiver<bool>,
) -> Result<(), Failure> {
    match crate::turn::or_cancelled(cancel, engine.project_messages(session)).await {
        None => Err(Failure::Cancelled),
        Some(Err(failure)) => Err(Failure::Other(failure.to_string())),
        Some(Ok(())) => Ok(()),
    }
}

/// 每步开始前的压缩（0.12 里 `agent/pre-step` 的监听者）：失败只记日志，这一步照常继续；同一个模型的容量配置问题
/// 只警告一次。
pub(crate) async fn before_step(
    engine: &Engine,
    session: &LiveSession,
    turn: u64,
    cancel: &mut watch::Receiver<bool>,
) {
    if *cancel.borrow() {
        return;
    }
    let subscription = session.state.lock().subscription.clone();
    match compact_if_needed(
        engine,
        session,
        turn,
        Trigger::Pressure,
        cancel,
        subscription.as_deref(),
    )
    .await
    {
        Ok(Some(compacted)) => tracing::info!(
            session = session.id,
            "{}",
            compacted.describe("step pressure")
        ),
        Ok(None) => {}
        // 同一个模型的容量配置问题只警告一次
        Err(Failure::Config { target, message }) => {
            if engine.warned_targets.lock().insert(target) {
                tracing::warn!(
                    session = session.id,
                    "step compaction failed: {message}; continuing the turn"
                );
            }
        }
        Err(failure) => tracing::warn!(
            session = session.id,
            "step compaction failed: {}; continuing the turn",
            failure.message()
        ),
    }
}

/// 请求被确认超出上下文窗口时的恢复（0.12 里 `agent/request-error` 的监听者）。返回是否重发这次请求：压缩让表层前进了
/// （压缩本身失败但修剪已经落盘也算），且没有取消。
pub(crate) async fn recover_overflow(
    engine: &Engine,
    session: &LiveSession,
    turn: u64,
    cancel: &mut watch::Receiver<bool>,
) -> bool {
    let generation = replace_generation(&session.state.lock().events);
    let advanced = || replace_generation(&session.state.lock().events) > generation;
    let subscription = session.state.lock().subscription.clone();
    match compact_if_needed(
        engine,
        session,
        turn,
        Trigger::Overflow,
        cancel,
        subscription.as_deref(),
    )
    .await
    {
        Err(failure) => {
            let cancelled = *cancel.borrow();
            if !cancelled && advanced() {
                tracing::warn!(
                    session = session.id,
                    "context-overflow compaction failed after durable surface progress: {}; retrying from the replacement surface",
                    failure.message()
                );
                return true;
            }
            tracing::warn!(
                session = session.id,
                "context-overflow compaction failed: {}; {}",
                failure.message(),
                if cancelled {
                    "cancellation prevents retry"
                } else {
                    "preserving the original request error"
                }
            );
            false
        }
        Ok(result) => {
            if *cancel.borrow() || !advanced() {
                return false;
            }
            if let Some(compacted) = result {
                tracing::info!(
                    session = session.id,
                    "{}",
                    compacted.describe("context overflow recovery")
                );
            }
            true
        }
    }
}

/// 手动压缩的命令结果与 `command/done` 共用同一份序列化，老客户端仍可以只读 text。
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CommandOutcome {
    pub command_id: String,
    pub kind: &'static str,
    pub text: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source_event_seq: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error_code: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub status: Option<u16>,
}

/// 手动压缩时会话还在做别的（0.12 的 `command-compact` 的 busy）。
const BUSY_TEXT: &str = "Compaction is unavailable because this process has an active compaction, or the agent is not idle.";

/// 手动 `/compact`（0.12 的 `command-compact` 加 `compaction-basic` 的 compactNow）：前后记 `command/run` 与
/// `command/done`；会话空闲时占住它（期间的发送排进队列，结束后接着跑），压缩最早的一段，只留最后一个单元。
pub async fn compact_now(engine: &Arc<Engine>, session_id: &str) -> anyhow::Result<CommandOutcome> {
    compact_now_with_instructions(engine, session_id, None).await
}

/// 带可选自定义重点的手动 `/compact <focus>`。
pub async fn compact_now_with_instructions(
    engine: &Arc<Engine>,
    session_id: &str,
    instructions: Option<&str>,
) -> anyhow::Result<CommandOutcome> {
    let focus = normalize_focus(instructions);
    let session = engine
        .session(session_id)?
        .ok_or_else(|| anyhow::anyhow!("session {session_id} not found"))?;
    let current = engine.request_proposal(&session);
    let subscription = if ftai_remote::Caller::current() == ftai_remote::Caller::Desktop {
        engine
            .routes
            .subscription(&current.provider, &current.model)
    } else {
        None
    };
    if subscription.is_none() {
        engine.ensure_external(&session)?;
    }
    engine.open_for_writing(&session)?;
    let command_id = engine.mint_command_id();
    session.record_one(Event::new(
        "command/run",
        json!({
            "commandId": command_id,
            "name": "compact",
            "args": focus.as_deref().unwrap_or(""),
            "source": { "kind": "user" },
        }),
    ))?;
    let result = match session.start_maintenance() {
        None => Err(Failure::Busy(BUSY_TEXT.into())),
        Some(mut cancel) => {
            let result = compact_idle(
                engine,
                &session,
                Some(&command_id),
                &mut cancel,
                subscription.as_ref(),
                focus.as_deref(),
            )
            .await;
            let cancelled = *cancel.borrow();
            finish_maintenance(engine, &session);
            result.map_err(|failure| {
                if cancelled {
                    Failure::Cancelled
                } else {
                    failure
                }
            })
        }
    };
    let outcome = command_outcome(command_id, result);
    session.record_one(Event::new("command/done", json!(&outcome)))?;
    Ok(outcome)
}

/// 放开维护占用的会话（手动压缩、插件的维护任务）：期间排进队列的发送接着跑，否则进行中的 Goal 接着排下一轮（同驱动回到空闲时）。
pub(crate) fn finish_maintenance(engine: &Arc<Engine>, session: &Arc<LiveSession>) {
    let again = session.stop_running();
    engine.catalog_changed();
    if again {
        crate::turn::wake(engine, session, false);
    } else {
        crate::goal::kick(engine, session);
    }
}

/// 压缩最早的一段，只留最后一个单元（0.12 的 compactNow 里占住会话之后的部分）。没有可压的历史时为 None。
async fn compact_idle(
    engine: &Engine,
    session: &LiveSession,
    command: Option<&str>,
    cancel: &mut watch::Receiver<bool>,
    subscription: Option<&Resolved>,
    focus: Option<&str>,
) -> Result<Option<Compacted>, Failure> {
    let attachments = engine.ctx.get(ATTACHMENTS);
    projected(engine, session, cancel).await?;
    let events = session.model_events();
    let measurement = meter::measure_routed(&events, attachments.as_deref(), &engine.routes);
    let Some((from, to)) = select_range(&events, &measurement, 0) else {
        return Ok(None);
    };
    let (start, end) = (measurement.nodes[from].seq, measurement.nodes[to].seq);
    compact_region(
        engine,
        session,
        start,
        end,
        Owner::Manual(command),
        cancel,
        subscription,
        focus,
    )
    .await
    .map(Some)
}

/// 命令结果不透传服务商的响应体。界面按结构化字段翻译，文本供旧客户端和命令行诊断。
fn command_outcome(
    command_id: String,
    result: Result<Option<Compacted>, Failure>,
) -> CommandOutcome {
    let failure = result.as_ref().err();
    let error = |text: &str| ("error", text.to_owned(), None);
    let (kind, text, source_event_seq) = match &result {
        Ok(None) => ("success", "No compactable history yet.".into(), None),
        Ok(Some(compacted)) => (
            "success",
            format!(
                "Compacted {} history items (~{} tokens).",
                compacted.shadowed.len(),
                compacted.shadowed_tokens
            ),
            Some(compacted.summary_seq),
        ),
        Err(failure @ (Failure::Request { .. } | Failure::ImagesOverBudget { .. })) => {
            error(&failure.request_description())
        }
        Err(Failure::Busy(_)) => error(BUSY_TEXT),
        Err(Failure::Cancelled) => error("Compaction cancelled."),
        Err(Failure::Changed(_)) => error(
            "The history selected for compaction changed before it could be replaced. The attempt is recorded in the session log.",
        ),
        Err(Failure::Commit(_)) => error(
            "Compaction did not finish cleanly; some session history may have changed. Inspect the current session state before retrying.",
        ),
        Err(_) => error(
            "Compaction could not produce a useful summary. The attempt is recorded in the session log.",
        ),
    };
    CommandOutcome {
        command_id,
        kind,
        text,
        source_event_seq,
        error_code: failure.and_then(Failure::event_code).map(str::to_owned),
        status: failure.and_then(Failure::status),
    }
}

/// 给 TS 插件的压缩（服务 `compaction`）。不持有引擎：服务存在插件框架里，引擎也持有框架的上下文。
struct Service(Weak<Engine>);

pub(crate) fn provide(ctx: &ftai_framework::Context, engine: &Arc<Engine>) -> anyhow::Result<()> {
    ctx.provide(
        COMPACTION_API,
        Arc::new(Service(Arc::downgrade(engine))) as Arc<dyn CompactionApi>,
    )?;
    Ok(())
}

/// 错误码同 0.12 的 ManualCompactionError；范围、模型这些没有单独分类的都算摘要没做成（同 0.12 的 throwManualFailure）。
fn api_error(failure: Failure) -> anyhow::Error {
    let code = match &failure {
        Failure::Busy(_) => "compaction/busy",
        Failure::Cancelled => "compaction/cancelled",
        Failure::Changed(_) => "compaction/changed",
        Failure::Commit(_) => "compaction/commit",
        Failure::Summary(_)
        | Failure::Request { .. }
        | Failure::ImagesOverBudget { .. }
        | Failure::Config { .. }
        | Failure::Other(_) => "compaction/summary",
    };
    ApiError::new(code, failure.message()).into()
}

/// 在自己的任务上跑一次插件发起的压缩。调用方中止时 future 被丢掉（`service.abort`），而 `compaction/start` 记下之后要走到
/// `compaction/end` 才放锁，不能跟着丢：丢掉时只发取消，压缩照常收尾。`upstream`（这一轮或这次维护的取消）转成同一个信号。
async fn detached<T, F, Fut>(upstream: Option<watch::Receiver<bool>>, work: F) -> anyhow::Result<T>
where
    F: FnOnce(watch::Receiver<bool>) -> Fut,
    Fut: Future<Output = T> + Send + 'static,
    T: Send + 'static,
{
    struct StopOnDrop(watch::Sender<bool>);

    impl Drop for StopOnDrop {
        fn drop(&mut self) {
            self.0.send_replace(true);
        }
    }

    let (stop, cancel) = watch::channel(false);
    let stop = StopOnDrop(stop);
    let mut task = tokio::spawn(work(cancel));
    let forward = async {
        if let Some(mut upstream) = upstream
            && upstream.wait_for(|cancelled| *cancelled).await.is_ok()
        {
            stop.0.send_replace(true);
        }
        // 来源不再取消或已经转过了：只等任务结束
        futures::future::pending::<()>().await
    };
    tokio::select! {
        finished = &mut task => Ok(finished?),
        () = forward => unreachable!("forwarding never finishes"),
    }
}

impl CompactionApi for Service {
    fn compact_now(
        &self,
        _caller: &Caller,
        session_id: String,
        source_command_id: Option<String>,
    ) -> BoxFuture<'static, anyhow::Result<Option<CompactionResult>>> {
        let engine = self.0.upgrade();
        async move {
            let engine = engine.context("the agent core is gone")?;
            let session = engine
                .session(&session_id)?
                .with_context(|| format!("session {session_id} does not exist"))?;
            engine.ensure_external(&session)?;
            engine.open_for_writing(&session)?;
            let cancel = session.start_maintenance().ok_or_else(|| {
                api_error(Failure::Busy(
                    "manual compaction requires an idle agent with no waking queued work".into(),
                ))
            })?;
            let done = detached(Some(cancel), move |mut cancel| async move {
                let compacted = compact_idle(
                    &engine,
                    &session,
                    source_command_id.as_deref(),
                    &mut cancel,
                    None,
                    None,
                )
                .await;
                finish_maintenance(&engine, &session);
                // 同手动压缩：取消了的不论败在哪一步都按取消报
                compacted.map_err(|failure| {
                    if *cancel.borrow() {
                        Failure::Cancelled
                    } else {
                        failure
                    }
                })
            })
            .await?;
            done.map(|compacted| compacted.map(Into::into))
                .map_err(api_error)
        }
        .boxed()
    }

    fn compact_if_needed(
        &self,
        _caller: &Caller,
        session_id: String,
        trigger: CompactionTrigger,
    ) -> BoxFuture<'static, anyhow::Result<Option<CompactionResult>>> {
        let engine = self.0.upgrade();
        async move {
            let engine = engine.context("the agent core is gone")?;
            let session = engine
                .session(&session_id)?
                .with_context(|| format!("session {session_id} does not exist"))?;
            engine.ensure_external(&session)?;
            engine.open_for_writing(&session)?;
            let trigger = match trigger {
                CompactionTrigger::Pressure => Trigger::Pressure,
                CompactionTrigger::ContextOverflow => Trigger::Overflow,
            };
            // 自动压缩属于开着的那一轮，这一轮取消时跟着停。没有开着的一轮时，真的要摘要就报 no open turn（同 0.12）
            let upstream = session.cancel_receiver();
            let turn = entry_state(&session.model_events()).0.unwrap_or_default();
            let done = detached(upstream, move |mut cancel| async move {
                compact_if_needed(&engine, &session, turn, trigger, &mut cancel, None).await
            })
            .await?;
            done.map(|compacted| compacted.map(Into::into))
                .map_err(api_error)
        }
        .boxed()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test(start_paused = true)]
    async fn cancelling_compaction_during_backoff_stops_the_retry() {
        let (stop, mut cancel) = watch::channel(false);
        let failure = Failure::Request {
            error: LlmError::new(ErrorCode::Timeout, "timeout"),
            retry_delay_ms: Some(500.0),
        };
        let wait = wait_for_retry("test", failure, 0, &mut cancel);
        tokio::pin!(wait);
        // 用暂停的时钟确认已进入退避，再发停止信号，不靠真实等待和调度时序。
        assert!(futures::poll!(&mut wait).is_pending());
        stop.send(true).unwrap();
        assert!(matches!(wait.await, Err(Failure::Cancelled)));
    }

    #[test]
    fn spec_matches_0_12_defaults() {
        // 不预留输出：阈值是窗口的八成与「窗口 − 65536」里小的那个，保留是窗口的 16%
        assert_eq!(
            spec("p/m", 1_048_576, 0).unwrap(),
            Spec {
                threshold: 838_860,
                retain: 167_772
            }
        );
        assert_eq!(
            spec("p/m", 200_000, 0).unwrap(),
            Spec {
                threshold: 134_464,
                retain: 32_000
            }
        );
        assert_eq!(
            spec("p/m", 128_000, 32_768).unwrap(),
            Spec {
                threshold: 29_696,
                retain: 15_237
            }
        );
        // 小窗口撑不起余量：按配置问题报出，不压
        assert!(matches!(
            spec("p/m", 65_536, 0),
            Err(Failure::Config { .. })
        ));
    }

    #[test]
    fn select_range_skips_recompacting_a_lone_checkpoint() {
        let mut events = vec![
            Event {
                seq: 0,
                time: 0,
                kind: "system/message".into(),
                data: json!({ "message": { "role": "system", "content": [{ "type": "text", "text": "sys" }] } }),
                surface_op: Some(SurfaceOp::Append),
                ignorable: false,
                source_event_seqs: Vec::new(),
            },
            Event {
                seq: 1,
                time: 0,
                kind: "user/message".into(),
                data: json!({
                    "role": "user",
                    "content": [{ "type": "text", "text": "<compacted-summary>old</compacted-summary>" }],
                    "source": { "kind": "compaction", "compactionId": "c-1" }
                }),
                surface_op: Some(SurfaceOp::Append),
                ignorable: false,
                source_event_seqs: Vec::new(),
            },
            Event {
                seq: 2,
                time: 0,
                kind: "user/message".into(),
                data: json!({ "role": "user", "content": [{ "type": "text", "text": "tail" }], "source": { "kind": "user" } }),
                surface_op: Some(SurfaceOp::Append),
                ignorable: false,
                source_event_seqs: Vec::new(),
            },
        ];
        let measurement = Measurement {
            total_tokens: 20_000,
            nodes: vec![
                meter::PricedNode {
                    seq: 0,
                    tokens: 100,
                    heuristic_tokens: 100,
                },
                meter::PricedNode {
                    seq: 1,
                    tokens: 1_500,
                    heuristic_tokens: 1_500,
                },
                meter::PricedNode {
                    seq: 2,
                    tokens: 15_000,
                    heuristic_tokens: 15_000,
                },
            ],
        };
        // 仅选中单个已有检查点 [1..=1] 时应返回 None，避免原地重压摘要。
        assert_eq!(select_range(&events, &measurement, 14_000), None);
        // 后面再多一条新历史且进入待压范围 [1..=2] 时则允许正常合并压缩。
        events.push(Event {
            seq: 3,
            time: 0,
            kind: "user/message".into(),
            data: json!({ "role": "user", "content": [{ "type": "text", "text": "newest" }], "source": { "kind": "user" } }),
            surface_op: Some(SurfaceOp::Append),
            ignorable: false,
            source_event_seqs: Vec::new(),
        });
        let measurement2 = Measurement {
            total_tokens: 30_000,
            nodes: vec![
                meter::PricedNode {
                    seq: 0,
                    tokens: 100,
                    heuristic_tokens: 100,
                },
                meter::PricedNode {
                    seq: 1,
                    tokens: 1_500,
                    heuristic_tokens: 1_500,
                },
                meter::PricedNode {
                    seq: 2,
                    tokens: 10_000,
                    heuristic_tokens: 10_000,
                },
                meter::PricedNode {
                    seq: 3,
                    tokens: 15_000,
                    heuristic_tokens: 15_000,
                },
            ],
        };
        assert_eq!(select_range(&events, &measurement2, 14_000), Some((1, 2)));
    }

    #[test]
    fn select_pressure_range_protects_unconsumed_tool_results_and_skips_tiny_prefixes() {
        let mk = |seq: u64, kind: &str, data: Value| Event {
            seq,
            time: 0,
            kind: kind.into(),
            data,
            surface_op: Some(SurfaceOp::Append),
            ignorable: false,
            source_event_seqs: Vec::new(),
        };
        let events = vec![
            mk(
                0,
                "system/message",
                json!({ "message": { "role": "system", "content": [{ "type": "text", "text": "sys" }] } }),
            ),
            mk(
                1,
                "user/message",
                json!({ "role": "user", "content": [{ "type": "text", "text": "read it" }], "source": { "kind": "user" } }),
            ),
            mk(
                2,
                "assistant/message",
                json!({ "message": { "role": "assistant", "content": [{ "type": "tool-call", "id": "c1", "name": "read", "arguments": "{}" }] } }),
            ),
            mk(
                3,
                "tool/result",
                json!({ "callId": "c1", "name": "read", "result": { "content": [{ "type": "text", "text": "big" }] } }),
            ),
        ];
        let measurement = Measurement {
            total_tokens: 30_000,
            nodes: vec![
                meter::PricedNode {
                    seq: 0,
                    tokens: 8_000,
                    heuristic_tokens: 8_000,
                },
                meter::PricedNode {
                    seq: 1,
                    tokens: 200,
                    heuristic_tokens: 200,
                },
                meter::PricedNode {
                    seq: 2,
                    tokens: 100,
                    heuristic_tokens: 100,
                },
                meter::PricedNode {
                    seq: 3,
                    tokens: 18_000,
                    heuristic_tokens: 18_000,
                },
            ],
        };
        // 即使 retain=0，也不能把尚未被模型读到的 tool/result(seq=3) 压掉；而前面只有 200 token 的 user/message，
        // 低于最小收益门槛 4000，应直接返回 None 跳过本步压缩。
        assert_eq!(select_pressure_range(&events, &measurement, 0, 4_000), None);
        // 若前置已消费历史足够大（如 10_000 token），则只压前置部分 [1..=1]，新 tool/result 仍保持在尾部。
        let large_prefix = Measurement {
            total_tokens: 40_000,
            nodes: vec![
                meter::PricedNode {
                    seq: 0,
                    tokens: 8_000,
                    heuristic_tokens: 8_000,
                },
                meter::PricedNode {
                    seq: 1,
                    tokens: 10_000,
                    heuristic_tokens: 10_000,
                },
                meter::PricedNode {
                    seq: 2,
                    tokens: 100,
                    heuristic_tokens: 100,
                },
                meter::PricedNode {
                    seq: 3,
                    tokens: 18_000,
                    heuristic_tokens: 18_000,
                },
            ],
        };
        assert_eq!(
            select_pressure_range(&events, &large_prefix, 0, 4_000),
            Some((1, 1))
        );
        // 既有检查点(6000 token) + 很短的新用户消息(200 token)：新增未压缩内容不足门槛，不应重跑摘要。
        let checkpoint_events = vec![
            mk(
                0,
                "system/message",
                json!({ "message": { "role": "system", "content": [{ "type": "text", "text": "sys" }] } }),
            ),
            mk(
                1,
                "user/message",
                json!({ "role": "user", "content": [{ "type": "text", "text": "<compacted-summary>s</compacted-summary>" }], "source": { "kind": "compaction", "compactionId": "c1" } }),
            ),
            mk(
                2,
                "user/message",
                json!({ "role": "user", "content": [{ "type": "text", "text": "next" }], "source": { "kind": "user" } }),
            ),
            mk(
                3,
                "assistant/message",
                json!({ "message": { "role": "assistant", "content": [{ "type": "tool-call", "id": "c2", "name": "read", "arguments": "{}" }] } }),
            ),
            mk(
                4,
                "tool/result",
                json!({ "callId": "c2", "name": "read", "result": { "content": [{ "type": "text", "text": "big" }] } }),
            ),
        ];
        let checkpoint_measurement = Measurement {
            total_tokens: 34_000,
            nodes: vec![
                meter::PricedNode {
                    seq: 0,
                    tokens: 8_000,
                    heuristic_tokens: 8_000,
                },
                meter::PricedNode {
                    seq: 1,
                    tokens: 6_000,
                    heuristic_tokens: 6_000,
                },
                meter::PricedNode {
                    seq: 2,
                    tokens: 200,
                    heuristic_tokens: 200,
                },
                meter::PricedNode {
                    seq: 3,
                    tokens: 100,
                    heuristic_tokens: 100,
                },
                meter::PricedNode {
                    seq: 4,
                    tokens: 18_000,
                    heuristic_tokens: 18_000,
                },
            ],
        };
        assert_eq!(
            select_pressure_range(&checkpoint_events, &checkpoint_measurement, 0, 4_000),
            None
        );
    }

    #[test]
    fn prunes_the_middle_by_code_points() {
        let text: String = "a".repeat(5000) + &"中".repeat(3000) + &"😀".repeat(2000);
        let blocks = vec![
            json!({ "type": "text", "text": text }),
            json!({ "type": "image", "attachmentId": "x" }),
        ];
        let pruned = prune_content(&blocks).unwrap();
        let kept = pruned[0]["text"].as_str().unwrap();
        assert!(kept.starts_with(&"a".repeat(4096)));
        assert!(kept.ends_with(&"😀".repeat(1024)));
        assert_eq!(
            kept.chars().count(),
            4096 + PRUNE_MARKER.chars().count() + 1024
        );
        assert_eq!(pruned[1], blocks[1]);
        assert!(prune_content(&[json!({ "type": "text", "text": "short" })]).is_none());
    }
}
