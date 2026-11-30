//! `ftai run`：连用户的后台服务跑一次任务后退出，不单起宿主（同 dsh 的 `--profile headless`）。
//!
//! - 建一个会话（或续 `--session` 给的），发一条，等这一轮结束，写出结果。会话与桌面端的放在一起，侧栏里看得到、能接着聊。
//! - 跑着时订阅 `host.attend`，宿主照常运行（定时任务、远程控制、MCP 等），同桌面端开着（crates/host/src/tier.rs）。
//! - 没有人应答：这个会话的审批一律拒绝、提问一律按关掉，模型收到后继续；不想被拒的工具换权限预设（`--preset`）。别的会话的
//!   请求不碰，桌面端照常弹卡。
//! - 到时限（从启动算起，拉起后台服务也算在内）、Ctrl-C 或 SIGTERM、stdout 的下游先走了（`| head -1`）：取消这一轮再退出。
//!   `ftai` 被强行结束时取消不了，这一轮在后台服务里照常跑完。

use std::io::{self, IsTerminal, Write};
use std::path::PathBuf;
use std::time::{Duration, Instant};

use serde_json::{Map, Value, json};
use tokio::sync::watch;

use crate::host::{CallError, Client};
use crate::messages::{Lang, Text};
use crate::models;

pub const OK: u8 = 0;
/// 这一轮以别的结局结束（报错、取消），或连不上后台服务。
pub const FAILED: u8 = 1;
pub const BAD_ARGS: u8 = 2;
pub const TIMED_OUT: u8 = 124;
pub const STOPPED: u8 = 130;

const DEFAULT_TIMEOUT: Duration = Duration::from_secs(1800);
const DEFAULT_PRESET: &str = "workspace-write";
/// 取消这一轮最多等这么久：后台服务不响应也要能退出。
const CANCEL_WAIT: Duration = Duration::from_secs(5);
const SPINNER_TICK: Duration = Duration::from_millis(120);
const SPINNER_FRAMES: [&str; 10] = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

#[derive(Debug, PartialEq)]
pub struct RunArgs {
    /// 可选：省略时按模型目录或默认模型自动推导。
    pub provider: Option<String>,
    /// 可选：省略时使用当前默认模型（也支持 `<来源>/<模型>` 快捷写法）。
    pub model: Option<String>,
    pub preset: String,
    pub reasoning: Option<String>,
    /// 续这个已有的会话；不存在时报错。不给时新建。
    pub session: Option<String>,
    pub timeout: Duration,
    pub cwd: PathBuf,
    /// stdout 逐行写事件，而不是只写最后的回复。
    pub json: bool,
    /// 命令行上的任务；没给或是 `-` 时从 stdin 读（[`task`]）。
    pub task: Vec<String>,
}

#[derive(Debug, PartialEq)]
pub enum BadArgs {
    #[allow(dead_code)]
    UnknownOption(String),
    #[allow(dead_code)]
    MissingValue(String),
    BadTimeout,
    NotADirectory(PathBuf),
    NoTask,
    EmptyTask,
}

/// 从 `clap::ArgMatches` 构造 [`RunArgs`]。
pub fn from_matches(matches: &clap::ArgMatches) -> Result<RunArgs, BadArgs> {
    let provider = matches.get_one::<String>("provider").cloned();
    let model = matches.get_one::<String>("model").cloned();
    let preset = matches
        .get_one::<String>("preset")
        .cloned()
        .unwrap_or_else(|| DEFAULT_PRESET.to_owned());
    let reasoning = matches.get_one::<String>("reasoning").cloned();
    let session = matches.get_one::<String>("session").cloned();
    let timeout = parse_timeout(matches.get_one::<String>("timeout").map(String::as_str))?;
    let cwd = parse_cwd(matches.get_one::<String>("cwd").map(String::as_str))?;
    let json = matches.get_flag("json");
    let task = matches
        .get_many::<String>("task")
        .into_iter()
        .flatten()
        .cloned()
        .collect();
    Ok(RunArgs {
        provider,
        model,
        preset,
        reasoning,
        session,
        timeout,
        cwd,
        json,
        task,
    })
}

fn parse_timeout(timeout: Option<&str>) -> Result<Duration, BadArgs> {
    match timeout {
        None => Ok(DEFAULT_TIMEOUT),
        Some(seconds) => seconds
            .trim()
            .parse::<f64>()
            .ok()
            .filter(|seconds| *seconds > 0.0)
            .and_then(|seconds| Duration::try_from_secs_f64(seconds).ok())
            .ok_or(BadArgs::BadTimeout),
    }
}

fn parse_cwd(cwd: Option<&str>) -> Result<PathBuf, BadArgs> {
    // 宿主要绝对路径；不是目录时发出去只会在后台服务里报一个看不出原因的错
    let raw = cwd.unwrap_or(".");
    let path = std::path::absolute(raw).map_err(|_| BadArgs::NotADirectory(PathBuf::from(raw)))?;
    if !path.is_dir() {
        return Err(BadArgs::NotADirectory(path));
    }
    Ok(path)
}

/// `run` 之后的参数（供单元测试直接调用）。选项与任务可以穿插，`--` 之后都是任务；同一个选项给了几次时取最后一次。
#[cfg(test)]
pub fn parse(args: &[&str]) -> Result<RunArgs, BadArgs> {
    let (mut provider, mut model, mut preset, mut reasoning, mut session, mut timeout, mut cwd) =
        (None, None, None, None, None, None, None);
    let mut json = false;
    let mut task = Vec::new();
    let mut rest = args.iter();
    while let Some(&arg) = rest.next() {
        if arg == "--" {
            task.extend(rest.map(|arg| (*arg).to_owned()));
            break;
        }
        if arg == "-" || !arg.starts_with('-') {
            task.push(arg.to_owned());
            continue;
        }
        let (name, inline) = match arg.split_once('=') {
            Some((name, value)) => (name, Some(value)),
            None => (arg, None),
        };
        if name == "--json" && inline.is_none() {
            json = true;
            continue;
        }
        let slot = match name {
            "--provider" | "-p" => &mut provider,
            "--model" | "-m" => &mut model,
            "--preset" => &mut preset,
            "--reasoning" => &mut reasoning,
            "--session" | "-s" => &mut session,
            "--timeout" | "-t" => &mut timeout,
            "--cwd" | "-C" => &mut cwd,
            _ => return Err(BadArgs::UnknownOption(arg.to_owned())),
        };
        let value = match inline {
            Some(value) => value,
            None => rest
                .next()
                .ok_or_else(|| BadArgs::MissingValue(name.to_owned()))?,
        };
        *slot = Some(value.to_owned());
    }
    let timeout = parse_timeout(timeout.as_deref())?;
    let cwd = parse_cwd(cwd.as_deref())?;
    Ok(RunArgs {
        provider,
        model,
        preset: preset.unwrap_or_else(|| DEFAULT_PRESET.to_owned()),
        reasoning,
        session,
        timeout,
        cwd,
        json,
        task,
    })
}

/// 要跑的任务：命令行上给了（不是 `-`）就用它，否则读 stdin；没给任务又在终端里时报错，不干等着输入。
pub fn task(
    args: &[String],
    stdin_is_terminal: bool,
    read_stdin: impl FnOnce() -> String,
) -> Result<String, BadArgs> {
    let joined = args.join(" ");
    if !args.is_empty() && joined != "-" {
        if joined.trim().is_empty() {
            return Err(BadArgs::EmptyTask);
        }
        return Ok(joined);
    }
    if args.is_empty() && stdin_is_terminal {
        return Err(BadArgs::NoTask);
    }
    let task = read_stdin();
    if task.trim().is_empty() {
        return Err(BadArgs::EmptyTask);
    }
    Ok(task)
}

/// 输出的去处：终端，或测试里收集起来。
pub trait Console {
    /// 写一行到 stdout；下游已经走了时返回错误。
    fn out(&mut self, line: &str) -> io::Result<()>;
    fn err(&mut self, line: &str);
    /// 在 stderr 原地刷新一行轻量进度（`None` 清掉进度行）；仅终端非 JSON 模式生效，不污染 stdout。
    fn progress(&mut self, _line: Option<&str>) {}
}

pub struct Terminal {
    show_progress: bool,
    has_progress: bool,
}

impl Terminal {
    fn new(show_progress: bool) -> Terminal {
        Terminal {
            show_progress,
            has_progress: false,
        }
    }

    fn clear_progress(&mut self) {
        if self.has_progress {
            let _ = write!(io::stderr().lock(), "\r\x1b[2K");
            let _ = io::stderr().lock().flush();
            self.has_progress = false;
        }
    }
}

impl Console for Terminal {
    fn out(&mut self, line: &str) -> io::Result<()> {
        self.clear_progress();
        // stdout 按行缓冲：每行写完就送出去，接收方逐行读得到
        writeln!(io::stdout().lock(), "{line}")
    }

    fn err(&mut self, line: &str) {
        self.clear_progress();
        let _ = writeln!(io::stderr().lock(), "{line}");
    }

    fn progress(&mut self, line: Option<&str>) {
        if !self.show_progress {
            return;
        }
        match line {
            Some(text) => {
                let _ = write!(io::stderr().lock(), "\r\x1b[2K{text}");
                let _ = io::stderr().lock().flush();
                self.has_progress = true;
            }
            None => self.clear_progress(),
        }
    }
}

/// 不再等下去的原因。
#[derive(Debug, PartialEq)]
pub enum Stop {
    TimedOut,
    Interrupted,
}

/// 时限与 Ctrl-C：不论这时在等什么都不再等。
pub struct Stops {
    pub deadline: tokio::time::Instant,
    pub interruption: watch::Receiver<bool>,
}

impl Stops {
    pub fn new(timeout: Duration, interruption: watch::Receiver<bool>) -> Stops {
        let now = tokio::time::Instant::now();
        // 给了极大的 --timeout 时加不上去：当作不限时
        let deadline = now
            .checked_add(timeout)
            .unwrap_or(now + Duration::from_secs(100 * 365 * 24 * 3600));
        Stops {
            deadline,
            interruption,
        }
    }

    async fn stopped(&mut self) -> Stop {
        tokio::select! {
            () = tokio::time::sleep_until(self.deadline) => Stop::TimedOut,
            () = super::interrupted(&mut self.interruption) => Stop::Interrupted,
        }
    }

    async fn guard<T>(&mut self, work: impl Future<Output = T>) -> Result<T, Stop> {
        tokio::select! {
            value = work => Ok(value),
            stop = self.stopped() => Err(stop),
        }
    }
}

/// 这一轮的结果，从落盘的事件算出：最后一条带文字的回复与 `turn/end` 的原因。
#[derive(Default)]
struct TurnResult {
    text: String,
    /// `turn/end` 的 `reason`（`{ kind, ... }`）；这一轮还没结束时为 None。
    reason: Option<Value>,
    started: bool,
}

impl TurnResult {
    /// 只看 `turn/start` 之后的：续一个上一轮没结束的会话时，打开写句柄会先补写上一轮的 `turn/end`（interrupted）并推过来，
    /// 不能当成这一轮的结束。
    fn push(&mut self, event: &Value) {
        let kind = event["type"].as_str();
        if kind == Some("turn/start") {
            self.started = true;
        }
        if !self.started {
            return;
        }
        match kind {
            Some("assistant/message") => {
                let text: String = event["data"]["message"]["content"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter(|block| block["type"] == "text")
                    .filter_map(|block| block["text"].as_str())
                    .collect();
                if !text.is_empty() {
                    self.text = text;
                }
            }
            Some("turn/end") => {
                self.reason = Some(match &event["data"]["reason"] {
                    Value::Null => json!({ "kind": "unknown" }),
                    reason => reason.clone(),
                });
            }
            _ => {}
        }
    }

    /// 模型正常答完才算成功：取消、报错、超过步数都是失败。
    fn succeeded(&self) -> bool {
        self.reason
            .as_ref()
            .is_some_and(|reason| reason["kind"] == "completed")
    }
}

/// 这一轮没正常走到结束。
enum Ended {
    Stop(Stop),
    /// stdout 的下游先走了。
    Broken,
    Failed(String),
}

impl From<Stop> for Ended {
    fn from(stop: Stop) -> Ended {
        Ended::Stop(stop)
    }
}

impl From<io::Error> for Ended {
    fn from(_: io::Error) -> Ended {
        Ended::Broken
    }
}

struct Turn<'a, C: Console> {
    text: Text,
    args: &'a RunArgs,
    console: &'a mut C,
    started: Instant,
    session_id: Option<String>,
    /// 实际使用的模型来源与模型 ID（解析完默认值后填入）。
    resolved_provider: Option<String>,
    resolved_model: Option<String>,
    /// 本轮因非交互模式自动拒绝的审批次数，用于结束时提醒用户可调整 `--preset`。
    rejected_approvals: usize,
    result: TurnResult,
}

impl<'a, C: Console> Turn<'a, C> {
    fn new(text: Text, args: &'a RunArgs, console: &'a mut C, started: Instant) -> Turn<'a, C> {
        Turn {
            text,
            args,
            console,
            started,
            session_id: None,
            resolved_provider: args.provider.clone(),
            resolved_model: args.model.clone(),
            rejected_approvals: 0,
            result: TurnResult::default(),
        }
    }

    /// 在连上的后台服务上跑这一轮，返回退出码。
    async fn drive(&mut self, client: &Client, task: &str, stops: &mut Stops) -> u8 {
        let code = match self.go(client, task, stops).await {
            Ok(code) => code,
            Err(Ended::Stop(Stop::TimedOut)) => self.timed_out(Some(client)).await,
            Err(Ended::Stop(Stop::Interrupted)) => {
                self.console.progress(None);
                self.cancel(client).await;
                STOPPED
            }
            // 没人读结果了：不让它在后台接着花额度
            Err(Ended::Broken) => {
                self.console.progress(None);
                self.cancel(client).await;
                FAILED
            }
            Err(Ended::Failed(message)) => self.fail(message),
        };
        self.console.progress(None);
        code
    }

    /// 取消这一轮，最多等 [`CANCEL_WAIT`]。还没有会话时什么也不做。
    async fn cancel(&self, client: &Client) {
        let Some(id) = &self.session_id else {
            return;
        };
        let cancelled = client.call("session.cancel", json!({ "sessionId": id }));
        let _ = tokio::time::timeout(CANCEL_WAIT, cancelled).await;
    }

    /// 写一条记录到 stdout，只在 `--json` 时。
    fn emit(&mut self, record: Value) -> io::Result<()> {
        if !self.args.json {
            return Ok(());
        }
        self.console.out(&record.to_string())
    }

    fn result_record(&self, reason: Value) -> Value {
        let mut record = Map::new();
        record.insert("type".into(), json!("result"));
        if let Some(id) = &self.session_id {
            record.insert("sessionId".into(), json!(id));
        }
        record.insert(
            "model".into(),
            json!(self.resolved_model.as_deref().unwrap_or_default()),
        );
        record.insert(
            "provider".into(),
            json!(self.resolved_provider.as_deref().unwrap_or_default()),
        );
        record.insert("preset".into(), json!(self.args.preset));
        record.insert(
            "durationMs".into(),
            json!(self.started.elapsed().as_millis() as u64),
        );
        record.insert("reason".into(), reason);
        record.insert("text".into(), json!(self.result.text));
        Value::Object(record)
    }

    fn call_failed(&self, error: &CallError) -> Ended {
        Ended::Failed(super::explain(self.text, error))
    }

    fn fail(&mut self, message: String) -> u8 {
        self.console.progress(None);
        let _ = self.emit(json!({ "type": "error", "message": message }));
        self.console.err(&self.text.failed(&message));
        FAILED
    }

    async fn timed_out(&mut self, client: Option<&Client>) -> u8 {
        self.console.progress(None);
        if let Some(client) = client {
            self.cancel(client).await;
        }
        let _ = self.emit(self.result_record(json!({ "kind": "timeout" })));
        let message = self
            .text
            .timed_out(self.args.timeout.as_secs_f64(), self.session_id.as_deref());
        self.console.err(&message);
        TIMED_OUT
    }

    /// 这个会话的审批拒绝、提问按关掉；别的会话的不碰。
    fn answer(&mut self, client: &Client, session_id: &str, item: &Value) -> io::Result<()> {
        if item["sessionId"].as_str() != Some(session_id) {
            return Ok(());
        }
        match item["type"].as_str() {
            Some("approval") => {
                self.rejected_approvals += 1;
                self.emit(json!({
                    "type": "interaction",
                    "kind": "approval",
                    "sessionId": session_id,
                    "toolName": item["toolName"],
                    "outcome": "rejected",
                }))?;
                client.send(
                    "approval.respond",
                    json!({ "id": item["id"], "outcome": "rejected" }),
                );
            }
            Some("question") => {
                self.emit(json!({
                    "type": "interaction",
                    "kind": "question",
                    "sessionId": session_id,
                    "outcome": "cancelled",
                }))?;
                client.send(
                    "question.answer",
                    json!({ "id": item["id"], "answers": null }),
                );
            }
            _ => {}
        }
        Ok(())
    }

    /// 格式化 stderr 单行进度文案。
    fn format_progress(&self, frame: usize, phase: &str, model: &str) -> String {
        let s = self.text.style();
        let spinner = SPINNER_FRAMES[frame % SPINNER_FRAMES.len()];
        let secs = self.started.elapsed().as_secs();
        format!(
            "{} {phase} {}",
            s.accent(spinner),
            s.dim(&format!("({model} · {secs}s)"))
        )
    }

    async fn go(&mut self, client: &Client, task: &str, stops: &mut Stops) -> Result<u8, Ended> {
        // 先拿着再建会话：这一轮里宿主一直按有人在用运行
        let mut attend = client.subscribe("host.attend", Value::Null);
        match stops.guard(attend.next()).await? {
            Some(Ok(_)) => {}
            Some(Err(error)) => return Err(self.call_failed(&error)),
            None => return Err(self.call_failed(&CallError::Disconnected)),
        }

        // 未同时指定 provider 与 model 时，从宿主模型目录自动解析默认模型或反查来源
        let (provider, model) = match (&self.args.provider, &self.args.model) {
            (Some(p), Some(m)) => (p.clone(), m.clone()),
            (p, m) => {
                let (_, catalog) = stops
                    .guard(models::fetch(client))
                    .await?
                    .map_err(|error| self.call_failed(&error))?;
                let sel = catalog
                    .resolve(p.as_deref(), m.as_deref(), self.text)
                    .map_err(Ended::Failed)?;
                (sel.provider, sel.model)
            }
        };
        self.resolved_provider = Some(provider.clone());
        self.resolved_model = Some(model.clone());

        // 续会话：只跟这次发送之后的事件，补过来的历史里有上一轮的 `turn/end`
        let mut after_seq = None;
        let session_id = match &self.args.session {
            Some(id) => {
                let history = stops
                    .guard(client.call("session.events", json!({ "sessionId": id })))
                    .await?
                    .map_err(|error| self.call_failed(&error))?;
                let Some(last) = history.as_array().and_then(|events| events.last()) else {
                    return Err(Ended::Failed(self.text.unknown_session(id)));
                };
                after_seq = Some(last["seq"].clone());
                self.session_id = Some(id.clone());
                id.clone()
            }
            None => {
                let id = format!("session-{}", uuid::Uuid::new_v4());
                self.session_id = Some(id.clone());
                stops
                    // 带上模型：宿主先核对可用再建，模型不对时直接报错，不会留下一个发送被拒的空会话
                    .guard(client.call(
                        "session.create",
                        json!({
                            "sessionId": id,
                            "cwd": self.args.cwd.to_string_lossy(),
                            "model": { "provider": provider, "model": model },
                        }),
                    ))
                    .await?
                    .map_err(|error| self.call_failed(&error))?;
                id
            }
        };

        // 发送之前先订阅：请求与事件都不会错过
        let mut interactions = client.subscribe("interactions.watch", Value::Null);
        let mut follow = json!({ "sessionId": session_id });
        if let Some(seq) = after_seq {
            follow["afterSeq"] = seq;
        }
        let mut following = client.subscribe("session.follow", follow);
        let mut setup = json!({
            "cwd": self.args.cwd.to_string_lossy(),
            "permissionPreset": self.args.preset,
            "provider": provider,
            "model": model,
        });
        if let Some(effort) = &self.args.reasoning {
            setup["reasoningEffort"] = json!(effort);
        }
        let prompt = client.call(
            "session.prompt",
            json!({
                "sessionId": session_id,
                "requestId": uuid::Uuid::new_v4().to_string(),
                "texts": [task],
                "setup": setup,
            }),
        );
        tokio::pin!(prompt);
        let (mut prompted, mut watching) = (false, true);
        let mut phase = match self.text.lang() {
            Lang::Zh => "正在思考…".to_owned(),
            Lang::En => "Thinking…".to_owned(),
        };
        let mut frame = 0usize;
        let mut ticker = tokio::time::interval(SPINNER_TICK);
        ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);

        let reason = loop {
            tokio::select! {
                done = &mut prompt, if !prompted => {
                    prompted = true;
                    done.map_err(|error| self.call_failed(&error))?;
                }
                _ = ticker.tick(), if !self.args.json => {
                    let line = self.format_progress(frame, &phase, &model);
                    self.console.progress(Some(&line));
                    frame = frame.wrapping_add(1);
                }
                item = following.next() => match item {
                    Some(Ok(item)) => {
                        if item["type"] != "event" {
                            continue;
                        }
                        let event = &item["event"];
                        self.emit(json!({ "type": "event", "event": event }))?;
                        if !self.args.json {
                            update_phase(&mut phase, event, self.text.lang());
                        }
                        self.result.push(event);
                        if let Some(reason) = &self.result.reason {
                            break reason.clone();
                        }
                    }
                    Some(Err(error)) => return Err(self.call_failed(&error)),
                    // 跟随断了（连接断开、会话没了）就等不到结束
                    None => return Err(Ended::Failed(self.text.disconnected().to_owned())),
                },
                item = interactions.next(), if watching => match item {
                    Some(Ok(item)) => self.answer(client, &session_id, &item)?,
                    _ => watching = false,
                },
                stop = stops.stopped() => return Err(stop.into()),
            }
        };

        self.console.progress(None);
        self.emit(self.result_record(reason.clone()))?;
        if !self.args.json {
            let text = self.result.text.clone();
            self.console.out(text.strip_suffix('\n').unwrap_or(&text))?;
            if self.rejected_approvals > 0 {
                let s = self.text.style();
                let hint = match self.text.lang() {
                    Lang::Zh => format!(
                        "{} 本次执行中有 {} 项需确认的操作被自动跳过，如需放行请配合 {} 调整权限",
                        s.warn("!"),
                        self.rejected_approvals,
                        s.accent("--preset danger-full-access")
                    ),
                    Lang::En => format!(
                        "{} {} action(s) requiring confirmation were skipped automatically; use {} if you want to allow them",
                        s.warn("!"),
                        self.rejected_approvals,
                        s.accent("--preset danger-full-access")
                    ),
                };
                self.console.err(&hint);
            }
        }
        if self.result.succeeded() {
            return Ok(OK);
        }
        let message = self.text.turn_ended(&reason.to_string(), &session_id);
        self.console.err(&message);
        Ok(FAILED)
    }
}

/// 根据宿主事件更新 stderr 进度状态文字。
fn update_phase(phase: &mut String, event: &Value, lang: Lang) {
    match event["type"].as_str() {
        Some("tool/call") => {
            let tool = event["data"]["name"]
                .as_str()
                .or_else(|| event["data"]["toolName"].as_str())
                .unwrap_or("tool");
            *phase = match lang {
                Lang::Zh => format!("正在执行工具 {tool}…"),
                Lang::En => format!("Running tool {tool}…"),
            };
        }
        Some("tool/result") | Some("assistant/message") => {
            *phase = match lang {
                Lang::Zh => "正在思考…".to_owned(),
                Lang::En => "Thinking…".to_owned(),
            };
        }
        _ => {}
    }
}

/// `ftai run`：连上（没在跑就拉起）后台服务，跑这一轮，返回退出码。
pub async fn run(text: Text, args: RunArgs, task: String) -> u8 {
    let started = Instant::now();
    let mut stops = Stops::new(args.timeout, super::interruption());
    let connected = stops.guard(super::connect()).await;
    let show_progress =
        !args.json && io::stderr().is_terminal() && std::env::var("TERM").as_deref() != Ok("dumb");
    let mut console = Terminal::new(show_progress);
    let mut turn = Turn::new(text, &args, &mut console, started);
    match connected {
        Ok(Ok((_, client))) => turn.drive(&client, &task, &mut stops).await,
        Ok(Err(error)) => turn.fail(format!("{error:#}")),
        Err(Stop::TimedOut) => turn.timed_out(None).await,
        Err(Stop::Interrupted) => STOPPED,
    }
}

#[cfg(test)]
mod tests;
