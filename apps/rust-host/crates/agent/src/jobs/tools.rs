//! 模型的 job 工具（0.12 的 `tool-jobs`，组合同 0.12：全取默认值）：job_output 读输出（可以等它结束）、job_list 列出、
//! job_kill 停下，名字、说明、参数与给模型看的文本照搬；系统提示里的用法段（`tool:jobs`）同样。
//!
//! 任务自己结束而模型没在等它时（转到后台的命令跑完了），告诉它的会话：会话空闲时作为一条消息开始新的一轮（0.12 的
//! wakeup），正在跑时放进插话。模型自己停下的、前台调用等着的、注册表撤销时停下的不通知。

use std::collections::HashSet;
use std::path::PathBuf;
use std::sync::{Arc, Mutex, Weak};

use ftai_ext::{ToolExecution, ToolSchema};
use ftai_framework::{Context, PluginSpec};
use futures::FutureExt;
use futures::future::BoxFuture;
use serde_json::{Value, json};

use super::{Channel, JOBS, JobChunk, JobEvent, JobRegistry, JobView, KillOutcome, SettleCause};
use crate::engine::Engine;
use crate::inbox::Target;
use crate::prompt;
use crate::registry::{Assemble, TOOLS, Tool, ToolExecutor, ToolResult};
use crate::remote::ENGINE;

/// job_output 等待的默认值与上限（毫秒）。
const WAIT_TIMEOUT_MS: f64 = 30_000.0;
const MAX_WAIT_TIMEOUT_MS: f64 = 600_000.0;
/// 系统提示里 job 工具的用法段（0.12 的 `system-prompt` 的 TOOL_JOBS）。
const TOOL_JOBS_ORDER: i32 = 1600;

/// 状态行：`[status: completed, exit code: 0]`。在跑时括号里是进度行，结束后是结束的原因（0.12 的 `tool-jobs` 的 jobDetail）。
pub(crate) fn status_line(job: &JobView) -> String {
    match job.progress.as_ref().or(job.detail.as_ref()) {
        Some(detail) => format!("[status: {}, {detail}]", job.status.as_str()),
        None => format!("[status: {}]", job.status.as_str()),
    }
}

/// 一次读到的输出给模型看的样子：stdout 的段依次接上，stderr 的段放在一个 `[stderr]` 小节里；有字节丢了时说明完整
/// 输出存在哪里（0.12 的 `tool-jobs` 的 renderModelDelta）。`log` 的段是生产方给观察者的旁白，不交给模型。
pub(crate) fn render_delta(chunks: &[JobChunk], lossy: bool, spill_paths: &[String]) -> String {
    let body = join_channels(chunks);
    let gap = chunks
        .iter()
        .any(|chunk| chunk.gap_before && chunk.channel != Some(Channel::Log));
    if !lossy && !gap {
        return body;
    }
    let separator = if !body.is_empty() && !body.ends_with('\n') {
        "\n"
    } else {
        ""
    };
    format!("{body}{separator}{}", dropped_notice(spill_paths))
}

/// stdout 的段接起来，再接 `[stderr]` 与 stderr 的段（0.12 的 `tool-bash` 的 ringDelta）。
pub(crate) fn join_channels(chunks: &[JobChunk]) -> String {
    let collect = |stderr: bool| -> String {
        chunks
            .iter()
            .filter(|chunk| chunk.channel != Some(Channel::Log))
            .filter(|chunk| (chunk.channel == Some(Channel::Stderr)) == stderr)
            .map(|chunk| chunk.text.as_str())
            .collect()
    };
    let (out, err) = (collect(false), collect(true));
    if err.is_empty() {
        return out;
    }
    let separator = if !out.is_empty() && !out.ends_with('\n') {
        "\n"
    } else {
        ""
    };
    format!("{out}{separator}[stderr]\n{err}")
}

pub(crate) fn dropped_notice(spill_paths: &[String]) -> String {
    let full = if spill_paths.is_empty() {
        "(unavailable)".to_owned()
    } else {
        spill_paths.join(", ")
    };
    format!("[some output was dropped from memory; full output: {full}]")
}

/// 文本的最后不超过 `max` 字节，从字符边界开始。
fn retain_tail(text: &str, max: usize) -> &str {
    let mut start = text.len().saturating_sub(max);
    while !text.is_char_boundary(start) {
        start += 1;
    }
    &text[start..]
}

/// 文本的开头不超过 `max` 字节，到字符边界为止。
fn retain_head(text: &str, max: usize) -> &str {
    let mut end = text.len().min(max);
    while !text.is_char_boundary(end) {
        end -= 1;
    }
    &text[..end]
}

/// `content` 加上 `suffix` 放进 `max` 字节：放不下时截 `content` 的开头，留下尾部、截断的说明与 `suffix`
/// （0.12 的 `tool-jobs` 的 fitWithSuffix）。
fn fit_with_suffix(content: &str, suffix: &str, max: usize, omitted: &str) -> String {
    if content.len() + suffix.len() <= max {
        return format!("{content}{suffix}");
    }
    let fixed = if content.ends_with(omitted.trim_start()) {
        suffix.to_owned()
    } else {
        format!("{omitted}{suffix}")
    };
    if fixed.len() >= max {
        return retain_tail(&fixed, max).to_owned();
    }
    format!("{}{fixed}", retain_tail(content, max - fixed.len()))
}

/// 任务自己结束时告诉模型的那条，放进任务声明的字节上限（0.12 的 `tool-jobs` 的 fitCompletionNotice）：放不下时依次截掉详情的尾部、
/// 整段详情、id 的尾部，最后留下的总是怎么读输出。
fn fit_completion_notice(job: &JobView) -> String {
    let prefix = format!("background job {}", job.id);
    let detail = format!(
        " ({}: {}) finished {}",
        job.kind,
        job.label,
        status_line(job)
    );
    let complete = format!("{prefix}{detail}. Read its output with job_output.");
    let Some(max) = job.output_limit_bytes.map(|max| max as usize) else {
        return complete;
    };
    if complete.len() <= max {
        return complete;
    }
    const ACTION: &str = "\nDone; job_output.";
    const OMITTED: &str = "\n[notice truncated]";
    let fixed = prefix.len() + OMITTED.len() + ACTION.len();
    if fixed <= max {
        return format!(
            "{prefix}{}{OMITTED}{ACTION}",
            retain_head(&detail, max - fixed)
        );
    }
    if prefix.len() + ACTION.len() <= max {
        return format!("{prefix}{ACTION}");
    }
    if ACTION.len() >= max {
        return retain_tail(ACTION, max).to_owned();
    }
    format!("{}{ACTION}", retain_head(&prefix, max - ACTION.len()))
}

/// 任务自己结束时告诉模型的那条。
fn completion_notice(job: &JobView) -> Value {
    let status = status_line(job);
    let text = fit_completion_notice(job);
    let summary = crate::turn::bound_summary(&format!("{} {} {status}", job.kind, job.label));
    prompt::user_message(
        &text,
        json!({ "kind": "tool-jobs", "form": "notice", "summary": summary }),
    )
}

#[derive(Clone, Copy)]
enum Kind {
    Output,
    List,
    Kill,
}

impl Kind {
    fn schema(self) -> ToolSchema {
        let job_id = json!({ "type": "string", "description": "Job id returned by the tool that started the background work." });
        let (name, description, parameters) = match self {
            Kind::Output => (
                "job_output",
                "Read incremental output from a background job since the previous read (capped at 256 KiB live or 16 KiB after completion), including the final result once finished.",
                json!({
                    "type": "object",
                    "properties": {
                        "job_id": job_id,
                        "wait": { "type": "boolean", "description": "Block until the job finishes or the timeout expires; a timed-out wait leaves the job running. Defaults to false." },
                        "timeout_ms": { "type": "number", "description": "Max wait in milliseconds with wait: true. Defaults to 30000 ms (30s), max 600000 ms (10m)." }
                    },
                    "required": ["job_id"]
                }),
            ),
            Kind::List => (
                "job_list",
                "List your background jobs (running and finished) with their ids, kinds, and statuses.",
                json!({ "type": "object", "properties": {} }),
            ),
            Kind::Kill => (
                "job_kill",
                "Request cancellation of a running background job.",
                json!({
                    "type": "object",
                    "properties": {
                        "job_id": job_id,
                        "reason": { "type": "string", "description": "Optional short reason, recorded in the log and forwarded to the job." }
                    },
                    "required": ["job_id"]
                }),
            ),
        };
        ToolSchema {
            name: name.into(),
            description: description.into(),
            parameters,
        }
    }
}

struct JobTool {
    kind: Kind,
    jobs: Arc<JobRegistry>,
    /// 模型用 job_kill 停下的任务：结束时不再通知。
    killed_by_model: Arc<Mutex<HashSet<String>>>,
}

impl ToolExecutor for JobTool {
    fn execute(&self, exec: ToolExecution, _cwd: PathBuf) -> BoxFuture<'static, ToolResult> {
        let (kind, jobs, killed) = (self.kind, self.jobs.clone(), self.killed_by_model.clone());
        async move {
            let value = crate::args::parse(&exec.arguments);
            let violations = crate::args::violations(&kind.schema().parameters, &value);
            if !violations.is_empty() {
                return ToolResult::failed(
                    &format!("invalid arguments: {}", violations.join("; ")),
                    "ToolArgsError",
                    "INVALID_ARGS",
                );
            }
            let caller = Some(exec.agent.id.as_str());
            let outcome = match kind {
                Kind::Output => output(&jobs, &value, caller).await,
                Kind::List => Ok(list(&jobs, caller)),
                Kind::Kill => kill(&jobs, &killed, &value, caller),
            };
            match outcome {
                Ok(text) => ToolResult::ok(text),
                Err(message) => ToolResult::error(&message),
            }
        }
        .boxed()
    }
}

fn job_id(value: &Value) -> Result<&str, String> {
    let id = value["job_id"].as_str().unwrap_or_default();
    if id.is_empty() {
        return Err(format!(
            "invalid job_id: expected a non-empty string, got {}",
            serde_json::to_string(id).unwrap_or_default()
        ));
    }
    Ok(id)
}

async fn output(jobs: &JobRegistry, value: &Value, caller: Option<&str>) -> Result<String, String> {
    let id = job_id(value)?;
    if value["wait"] == Value::Bool(true) {
        let timeout = value["timeout_ms"]
            .as_f64()
            .unwrap_or(WAIT_TIMEOUT_MS)
            .min(MAX_WAIT_TIMEOUT_MS);
        jobs.wait(id, timeout, caller).await?;
    }
    let read = jobs.read(id, caller)?;
    let mut text = render_delta(&read.chunks, read.lossy, &read.job.output.spill_paths);
    // 增量之后是结果，只有结束后第一次读才有（0.12 的 `tool-jobs` 的 readBody）
    if let Some(result) = &read.result {
        if !text.is_empty() && !text.ends_with('\n') {
            text.push('\n');
        }
        text.push_str(result);
    }
    let body = if text.is_empty() {
        "(no new output)".to_owned()
    } else {
        text
    };
    let status = status_line(&read.job);
    let Some(max) = read.job.output_limit_bytes else {
        let separator = if body.ends_with('\n') { "" } else { "\n" };
        return Ok(format!("{body}{separator}{status}"));
    };
    // 任务声明了上限：状态行总是留着，截的是输出的开头
    let content = body.strip_suffix('\n').unwrap_or(&body);
    Ok(fit_with_suffix(
        content,
        &format!("\n{status}"),
        max as usize,
        "\n[output truncated]",
    ))
}

fn list(jobs: &JobRegistry, caller: Option<&str>) -> String {
    let jobs = jobs.list(caller);
    if jobs.is_empty() {
        return "(no background jobs)".into();
    }
    jobs.iter()
        .map(|job| {
            format!(
                "{} [{}] {} — {}",
                job.id,
                job.kind,
                job.status.as_str(),
                job.label
            )
        })
        .collect::<Vec<_>>()
        .join("\n")
}

fn kill(
    jobs: &JobRegistry,
    killed: &Mutex<HashSet<String>>,
    value: &Value,
    caller: Option<&str>,
) -> Result<String, String> {
    let id = job_id(value)?;
    let outcome = jobs.kill(id, caller, value["reason"].as_str())?;
    if outcome == KillOutcome::Requested {
        killed.lock().unwrap().insert(id.to_owned());
    }
    let job = jobs.get(id, caller)?;
    let text = match outcome {
        KillOutcome::AlreadyFinished => {
            format!("job {} had already finished {}", job.id, status_line(&job))
        }
        KillOutcome::Requested => format!("requested cancellation of job {}", job.id),
    };
    Ok(match job.output_limit_bytes {
        Some(max) => fit_with_suffix(&text, "", max as usize, "\n[result truncated]"),
        None => text,
    })
}

/// 任务自己结束而没人等它时通知它的会话。
fn notify(engine: &Weak<Engine>, killed: &Mutex<HashSet<String>>, event: &JobEvent) {
    let (job, cause, awaited) = match event {
        JobEvent::Removed { job } => {
            killed.lock().unwrap().remove(&job.id);
            return;
        }
        JobEvent::Settled {
            job,
            cause,
            awaited,
        } => (job, *cause, *awaited),
        _ => return,
    };
    if killed.lock().unwrap().remove(&job.id) || awaited || cause == SettleCause::Teardown {
        return;
    }
    let (Some(owner), Some(engine)) = (&job.owner, engine.upgrade()) else {
        return;
    };
    let Ok(Some(session)) = engine.session(owner) else {
        return;
    };
    let target = if session.running() {
        Target::NextStep
    } else {
        Target::NextTurn
    };
    if let Err(error) = crate::turn::send(&engine, &session, completion_notice(job), target) {
        tracing::warn!(
            job = job.id,
            "job completion notice was not delivered: {error:#}"
        );
    }
}

/// 生成 `tool:jobs` 系统提示词段：无 job 工具时省略；存在 `schedule_create` 或 `create_goal` 时按可用工具（含 deferred）补充职责边界，避免引用被收起的工具。
fn jobs_section(input: &Assemble<'_>) -> String {
    let has_active = |name: &str| input.tools.iter().any(|tool| tool.schema.name == name);
    // 跨工具职责划分需兼顾 deferred 工具，确保尚未按需加载的 schedule_create / create_goal 仍能被正确路由
    let has_available = |name: &str| {
        input
            .tools
            .iter()
            .chain(input.deferred.iter())
            .any(|tool| tool.schema.name == name)
    };
    if !has_active("job_output") && !has_active("job_list") && !has_active("job_kill") {
        return String::new();
    }
    let mut text = "Track every background job id you start. You are notified in-session when a job finishes — do not busy-poll or sleep on one; keep working on independent steps and do not duplicate a running job's work. Before giving a final answer, collect every still-relevant job with job_output (set wait: true only when you are genuinely blocked on it), and job_kill jobs that stopped mattering.".to_owned();
    match (
        has_available("schedule_create"),
        has_available("create_goal"),
    ) {
        (true, true) => text.push_str("\nBackground jobs are ephemeral in-session runs (max 10); use schedule_create for future or recurring reminders, and create_goal for multi-round loops."),
        (true, false) => text.push_str("\nBackground jobs are ephemeral in-session runs (max 10); use schedule_create for future or recurring reminders."),
        (false, true) => text.push_str("\nBackground jobs are ephemeral in-session runs (max 10); use create_goal for multi-round loops."),
        (false, false) => {}
    }
    text
}

/// job 工具、用法段与结束通知作为一个核心插件（0.12 的 tool-jobs）。
pub fn plugin() -> PluginSpec {
    PluginSpec::new("tool-jobs", |ctx: Context, (): ()| async move {
        let registry = ctx
            .get(TOOLS)
            .ok_or_else(|| anyhow::anyhow!("tool registry is gone"))?;
        let jobs = ctx
            .get(JOBS)
            .ok_or_else(|| anyhow::anyhow!("job registry is gone"))?;
        let engine = ctx
            .get(ENGINE)
            .ok_or_else(|| anyhow::anyhow!("agent engine is gone"))?;
        let killed_by_model = Arc::new(Mutex::new(HashSet::new()));
        for kind in [Kind::Output, Kind::List, Kind::Kill] {
            registry.register(
                &ctx,
                None,
                Tool {
                    schema: kind.schema(),
                    executor: Arc::new(JobTool {
                        kind,
                        jobs: jobs.clone(),
                        killed_by_model: killed_by_model.clone(),
                    }),
                    needs_approval: false,
                },
            )?;
        }
        registry.section_with(
            &ctx,
            None,
            "tool:jobs",
            TOOL_JOBS_ORDER,
            Arc::new(jobs_section),
        );
        let engine = Arc::downgrade(&engine);
        let subscription = jobs.subscribe(move |event| notify(&engine, &killed_by_model, event));
        ctx.effect(move || jobs.unsubscribe(subscription));
        Ok(())
    })
    .inject(&[TOOLS.name(), JOBS.name(), ENGINE.name()])
}

#[cfg(test)]
mod tests {
    use super::*;
    use ftai_ext::{JobOutputInfo, JobStatus};

    fn job(limit: Option<u64>) -> JobView {
        JobView {
            id: "work-1".into(),
            kind: "work".into(),
            label: "a long label".into(),
            owner: None,
            output_limit_bytes: limit,
            status: JobStatus::Completed,
            progress: None,
            detail: None,
            started_at: 0,
            finished_at: Some(1),
            output: JobOutputInfo {
                total: 0,
                earliest: 0,
                spill_paths: Vec::new(),
            },
        }
    }

    /// 上限只截给模型看的文本，总不超过上限，留下的总是最要紧的部分；没声明上限时原样。
    #[test]
    fn output_limits_keep_what_matters() {
        let complete = "background job work-1 (work: a long label) finished [status: completed]. Read its output with job_output.";
        assert_eq!(fit_completion_notice(&job(None)), complete);
        for limit in [10, 30, 45, 60, 200] {
            assert!(fit_completion_notice(&job(Some(limit))).len() <= limit as usize);
        }
        assert_eq!(
            fit_completion_notice(&job(Some(45))),
            "background job work-1\nDone; job_output."
        );
        assert_eq!(
            fit_with_suffix("0123456789", "\n[status]", 40, "\n[cut]"),
            "0123456789\n[status]"
        );
        assert_eq!(
            fit_with_suffix("0123456789", "\n[status]", 18, "\n[cut]"),
            "789\n[cut]\n[status]"
        );
        // 不从字符中间截
        assert_eq!(retain_tail("üü", 3), "ü");
        assert_eq!(retain_head("üü", 3), "ü");
    }

    /// `log` 的段只给观察者：模型看不到，它的缺口也不算。
    #[test]
    fn log_chunks_do_not_reach_the_model() {
        let chunk = |text: &str, channel, gap_before| JobChunk {
            at: 0,
            text: text.into(),
            channel,
            gap_before,
        };
        let chunks = [
            chunk("phase 1\n", Some(Channel::Log), true),
            chunk("out\n", Some(Channel::Stdout), false),
            chunk("err\n", Some(Channel::Stderr), false),
        ];
        assert_eq!(render_delta(&chunks, false, &[]), "out\n[stderr]\nerr\n");
    }

    #[test]
    fn job_output_schema_and_section_gate_on_visible_tools() {
        let output = Kind::Output.schema();
        assert!(output.description.contains("256 KiB live or 16 KiB"));
        assert!(!output.description.contains("stream jobs"));
        assert!(!output.description.contains("final-output job"));
        assert_eq!(
            output.parameters["properties"]["timeout_ms"]["description"],
            "Max wait in milliseconds with wait: true. Defaults to 30000 ms (30s), max 600000 ms (10m)."
        );

        let dummy_tool = |name: &str| Tool {
            schema: ToolSchema {
                name: name.into(),
                description: String::new(),
                parameters: json!({}),
            },
            executor: Arc::new(JobTool {
                kind: Kind::List,
                jobs: Arc::new(JobRegistry::default()),
                killed_by_model: Arc::default(),
            }),
            needs_approval: false,
        };
        let render = |names: &[&str]| {
            let tools: Vec<Tool> = names.iter().map(|name| dummy_tool(name)).collect();
            jobs_section(&Assemble {
                session_id: "s1",
                cwd: std::path::Path::new("/w"),
                events: &[],
                tools: &tools,
                deferred: &[],
            })
        };
        assert_eq!(render(&[]), "");
        let base_only = render(&["job_output"]);
        assert!(!base_only.contains("schedule_create"));
        assert!(!base_only.contains("create_goal"));
        let with_schedule = render(&["job_output", "schedule_create"]);
        assert!(with_schedule.contains("schedule_create"));
        assert!(!with_schedule.contains("create_goal"));
        let with_goal = render(&["job_output", "create_goal"]);
        assert!(!with_goal.contains("schedule_create"));
        assert!(with_goal.contains("create_goal"));
        let with_both = render(&["job_output", "schedule_create", "create_goal"]);
        assert!(with_both.contains("schedule_create") && with_both.contains("create_goal"));

        // 目标工具落在 deferred 中时，跨工具职责路由同样生效
        let active_jobs = [dummy_tool("job_output")];
        let deferred_targets = [dummy_tool("schedule_create"), dummy_tool("create_goal")];
        let with_deferred = jobs_section(&Assemble {
            session_id: "s1",
            cwd: std::path::Path::new("/w"),
            events: &[],
            tools: &active_jobs,
            deferred: &deferred_targets,
        });
        assert!(with_deferred.contains("schedule_create") && with_deferred.contains("create_goal"));
    }
}
