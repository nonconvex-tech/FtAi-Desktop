//! `--code-worker`：执行一段模型脚本的子进程，由 [`crate::runtime`] 拉起，一个进程只跑一段。
//!
//! - 引擎是编进宿主的 QuickJS，去掉 TypeScript 类型用 swc。脚本里没有文件、网络与进程接口，全部外部操作经标准输入输出上
//!   按行的 JSON 请宿主代办；进程自己再由 [`confine`] 锁住。
//! - 标准输入由单独的线程读：读到头就代表宿主没了，直接退出，正在死循环的脚本也不例外。超时与取消由宿主结束进程。
//! - 引擎与引导脚本在收到脚本之前备好，待命进程拿到活就能跑。

pub mod confine;

use std::cell::RefCell;
use std::collections::{BTreeMap, HashMap};
use std::io::{BufRead, Write};
use std::rc::Rc;
use std::sync::mpsc::{self, Receiver, RecvTimeoutError, Sender};
use std::time::{Duration, Instant};

use rquickjs::context::EvalOptions;
use rquickjs::function::Opt;
use rquickjs::loader::{ImportAttributes, Loader, Resolver};
use rquickjs::promise::PromiseState;
use rquickjs::{
    Array, CatchResultExt, CaughtError, Context, Ctx, Error, Function, Module, Object, Persistent,
    Promise, Runtime, Value,
};
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use serde_json::json;
use serde_json::value::RawValue;

/// 让宿主可执行文件以这个身份运行的参数。
pub const FLAG: &str = "--code-worker";

const BOOTSTRAP: &str = include_str!("bootstrap.js");
const LOCALE: &str = include_str!("locale.js");

/// 脚本能用的内存。到顶时脚本收到一个报错，进程不会崩溃。
const MEMORY_LIMIT: usize = 256 * 1024 * 1024;
/// 内存到顶之后另给的余量，只够把错误整理成文字发出去。
const MEMORY_HEADROOM: usize = 16 * 1024 * 1024;
const OUT_OF_MEMORY: &str =
    "the script ran out of memory (256 MB limit); process the data in smaller pieces";

/// 脚本的调用栈上限，要明显小于线程栈：引擎自己的 C 调用也在同一条栈上。
const SCRIPT_STACK: usize = 4 * 1024 * 1024;
const THREAD_STACK: usize = 16 * 1024 * 1024;

/// `setTimeout` 的上限，同旧实现。
const MAX_DELAY_MS: f64 = 60_000.0;

/// 宿主发来的一行：先只看是什么，其余按需再取。
#[derive(Deserialize)]
struct Header {
    #[serde(rename = "type")]
    kind: String,
    #[serde(default)]
    id: u64,
}

struct Frame {
    header: Header,
    line: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Run {
    code: String,
    args: Box<RawValue>,
    tools: Box<RawValue>,
    max_log_chars: usize,
    max_output_chars: usize,
    max_parallel: usize,
}

/// 脚本的结果，字段与 [`crate::runtime`] 的 `WorkerMessage::Done` 对应。
#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
struct Done {
    ok: bool,
    has_value: bool,
    value_text: String,
    value_truncated: bool,
    emitted_text: String,
    emitted_text_truncated: bool,
    images: Vec<String>,
    logs: String,
    logs_truncated: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<Failure>,
}

#[derive(Serialize)]
struct Failure {
    kind: &'static str,
    name: String,
    message: String,
    code: Option<String>,
}

impl Failure {
    fn syntax(message: impl Into<String>) -> Self {
        Failure {
            kind: "syntax",
            name: "SyntaxError".into(),
            message: message.into(),
            code: None,
        }
    }

    fn runtime(name: &str, message: impl Into<String>) -> Self {
        Failure {
            kind: "runtime",
            name: name.into(),
            message: message.into(),
            code: None,
        }
    }

    fn out_of_memory() -> Self {
        Failure::runtime("RangeError", OUT_OF_MEMORY)
    }
}

/// 引导脚本 `formatResult`、`collectEmitted`、`formatError` 的返回。
#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Returned {
    has_value: bool,
    value_text: String,
    value_truncated: bool,
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Emitted {
    text: String,
    text_truncated: bool,
    images: Vec<String>,
}

#[derive(Deserialize)]
struct Thrown {
    name: String,
    message: String,
    code: Option<String>,
}

type Callback = Persistent<Function<'static>>;

/// 引擎回调与主循环共用的状态。都在同一个线程上。
#[derive(Default)]
struct Shared {
    next_call: u64,
    calls: HashMap<u64, Callback>,
    next_timer: u64,
    timers: BTreeMap<(Instant, u64), Callback>,
    /// 被拒绝、还没有人处理的 Promise 与原因，后来有人处理了就划掉。
    unhandled: Vec<(Persistent<Value<'static>>, Persistent<Value<'static>>)>,
    logs: String,
    /// 日志已用的 UTF-16 单元数，与脚本里字符串长度的算法一致。
    logs_len: usize,
    logs_truncated: bool,
    max_logs: usize,
}

/// 进程入口，不返回。
pub fn main() -> ! {
    if let Err(error) = confine::enter() {
        refuse(&error);
    }
    let (sender, frames) = mpsc::channel();
    std::thread::spawn(move || read_frames(&sender));
    let served = std::thread::Builder::new()
        .stack_size(THREAD_STACK)
        .spawn(move || serve(&frames))
        .map(|thread| thread.join());
    // 正常时 serve 自己退出，走到这里是线程没起来或崩了，原因已经在 stderr 上
    if let Err(error) = served {
        eprintln!("cannot start the script thread: {error}");
    }
    std::process::exit(1)
}

/// 没有围起来就不运行：说明原因后退出，宿主把 stderr 带进报错。
fn refuse(error: &anyhow::Error) -> ! {
    eprintln!("cannot confine the code worker: {error:#}");
    std::process::exit(1)
}

fn read_frames(frames: &Sender<Frame>) {
    for line in std::io::stdin().lock().lines() {
        let Ok(line) = line else { break };
        if let Ok(header) = serde_json::from_str(&line)
            && frames.send(Frame { header, line }).is_err()
        {
            return;
        }
    }
    std::process::exit(0);
}

fn write_frame(frame: &impl Serialize) {
    let mut out = std::io::stdout().lock();
    if serde_json::to_writer(&mut out, frame).is_ok() {
        let _ = out.write_all(b"\n").and_then(|()| out.flush());
    }
}

/// 跑一段脚本，写出结果后退出进程。不返回：引擎里还留着脚本的回调，析构它会触发 QuickJS 的断言而崩溃。
fn serve(frames: &Receiver<Frame>) -> ! {
    let engine = Engine::new().expect("the script engine starts");
    if let Err(error) = confine::lock() {
        refuse(&error);
    }
    let frame = frames
        .iter()
        .find(|frame| frame.header.kind == "run")
        .expect("the reader exits the process before it hangs up");
    let run: Run = serde_json::from_str(&frame.line).expect("the host sends a complete run frame");
    drop(frame);
    let mut done = engine.run(&run, frames).unwrap_or_else(|mut error| {
        error.message = truncate(&error.message, run.max_output_chars).0.to_owned();
        Done {
            error: Some(error),
            ..Done::default()
        }
    });
    let mut shared = engine.shared.borrow_mut();
    done.logs = std::mem::take(&mut shared.logs);
    done.logs_truncated = shared.logs_truncated;

    #[derive(Serialize)]
    struct Tagged<'a> {
        r#type: &'static str,
        #[serde(flatten)]
        done: &'a Done,
    }
    write_frame(&Tagged {
        r#type: "done",
        done: &done,
    });
    std::process::exit(0)
}

/// 按 UTF-16 单元截断（脚本里字符串长度的算法），不切开代理对。返回是否截过。
fn truncate(text: &str, max: usize) -> (&str, bool) {
    let mut length = 0;
    for (at, c) in text.char_indices() {
        length += c.len_utf16();
        if length > max {
            return (&text[..at], true);
        }
    }
    (text, false)
}

/// 去掉 TypeScript 的类型。先原位抹成空白，行列号不变；有 `enum` 这类抹不掉的写法时才改写成 JavaScript。
fn strip_types(source: &str) -> Result<String, String> {
    use swc_common::errors::Handler;
    use swc_common::sync::Lrc;
    use swc_common::{GLOBALS, SourceMap};
    use swc_ts_fast_strip::{Mode, Options, operate};

    let convert = |mode| {
        let map: Lrc<SourceMap> = Lrc::default();
        let handler = Handler::with_emitter_writer(Box::new(std::io::sink()), Some(map.clone()));
        let options = Options {
            module: Some(false),
            mode,
            ..Options::default()
        };
        GLOBALS
            .set(&Default::default(), || {
                operate(&map, &handler, source.to_owned(), options)
            })
            .map(|output| output.code)
            .map_err(|error| error.message)
    };
    convert(Mode::StripOnly).or_else(|_| convert(Mode::Transform))
}

/// 动态 `import()` 一律失败。抛的是脚本自己的 `Error`，由引导脚本造，脚本改了全局的 `Error` 也不受影响。
struct NoImport(Rc<RefCell<Option<Callback>>>);

impl Resolver for NoImport {
    fn resolve<'js>(
        &mut self,
        ctx: &Ctx<'js>,
        _base: &str,
        _name: &str,
        _attributes: Option<ImportAttributes<'js>>,
    ) -> rquickjs::Result<String> {
        let make_error = self.0.borrow().clone().ok_or(Error::Unknown)?;
        let error: Value = make_error
            .restore(ctx)?
            .call(("Dynamic import() is disabled inside exec; use tools.* instead.",))?;
        Err(ctx.throw(error))
    }
}

impl Loader for NoImport {
    fn load<'js>(
        &mut self,
        _ctx: &Ctx<'js>,
        name: &str,
        _attributes: Option<ImportAttributes<'js>>,
    ) -> rquickjs::Result<Module<'js>> {
        Err(Error::new_loading(name))
    }
}

/// 引导脚本返回的一组函数。
type Helpers = Persistent<Object<'static>>;

struct Engine {
    runtime: Runtime,
    context: Context,
    shared: Rc<RefCell<Shared>>,
    make_error: Rc<RefCell<Option<Callback>>>,
}

impl Engine {
    fn new() -> rquickjs::Result<Engine> {
        let runtime = Runtime::new()?;
        runtime.set_memory_limit(MEMORY_LIMIT);
        runtime.set_max_stack_size(SCRIPT_STACK);
        let context = Context::full(&runtime)?;
        let shared = Rc::new(RefCell::new(Shared::default()));
        let make_error = Rc::new(RefCell::new(None));
        runtime.set_loader(NoImport(make_error.clone()), NoImport(make_error.clone()));
        let tracked = shared.clone();
        runtime.set_host_promise_rejection_tracker(Some(Box::new(
            move |ctx, promise, reason, handled| {
                let mut shared = tracked.borrow_mut();
                if handled {
                    shared.unhandled.retain(|(known, _)| {
                        known
                            .clone()
                            .restore(&ctx)
                            .is_ok_and(|known| known != promise)
                    });
                } else {
                    shared.unhandled.push((
                        Persistent::save(&ctx, promise),
                        Persistent::save(&ctx, reason),
                    ));
                }
            },
        )));
        context.with(|ctx| {
            let locale: Function = ctx.eval(LOCALE)?;
            locale.call::<_, ()>((Function::new(ctx.clone(), zone_offset)?,))?;
            // 本机时区由 C 库在第一次用到时从系统文件读进来，进程锁住之后就读不到了
            ctx.eval::<(), _>("new Date().getTimezoneOffset()")
        })?;
        Ok(Engine {
            runtime,
            context,
            shared,
            make_error,
        })
    }

    fn run(&self, run: &Run, frames: &Receiver<Frame>) -> Result<Done, Failure> {
        self.shared.borrow_mut().max_logs = run.max_log_chars;
        // 与脚本第一行同在一行，报错里的行号就是脚本自己的行号
        let source = format!(
            "(async function __ftaiExec() {{ 'use strict'; {}\n}})",
            run.code
        );
        let compiled = strip_types(&source).map_err(Failure::syntax)?;
        let helpers = self
            .context
            .with(|ctx| self.bootstrap(&ctx, run).catch(&ctx).map_err(internal))?;
        let promise = self.context.with(|ctx| start(&ctx, compiled, &helpers))?;
        self.drive(&promise, &helpers, run.max_output_chars, frames)
    }

    /// 装好脚本能用的全局函数。
    fn bootstrap<'js>(&self, ctx: &Ctx<'js>, run: &Run) -> rquickjs::Result<Helpers> {
        let shared = &self.shared;
        let send = {
            let shared = shared.clone();
            move |ctx: Ctx<'js>, request: Value<'js>, reply: Function<'js>| {
                call_host(&ctx, &shared, &request, reply)
            }
        };
        let log = {
            let shared = shared.clone();
            move |level: String, text: String| shared.borrow_mut().log(&level, &text)
        };
        let set_timer = {
            let shared = shared.clone();
            move |ctx: Ctx<'js>, callback: Function<'js>, delay: Opt<f64>| {
                let delay = delay.0.unwrap_or(0.0).clamp(0.0, MAX_DELAY_MS) as u64;
                let mut shared = shared.borrow_mut();
                shared.next_timer += 1;
                let id = shared.next_timer;
                let due = Instant::now() + Duration::from_millis(delay);
                shared
                    .timers
                    .insert((due, id), Persistent::save(&ctx, callback));
                id as f64
            }
        };
        let clear_timer = {
            let shared = shared.clone();
            move |id: f64| {
                shared
                    .borrow_mut()
                    .timers
                    .retain(|(_, timer), _| *timer as f64 != id);
            }
        };

        // 参数超过绑定库一次能传的个数，放进数组再展开
        let arguments = Array::new(ctx.clone())?;
        arguments.set(0, Function::new(ctx.clone(), send)?)?;
        arguments.set(1, Function::new(ctx.clone(), log)?)?;
        arguments.set(2, Function::new(ctx.clone(), set_timer)?)?;
        arguments.set(3, Function::new(ctx.clone(), clear_timer)?)?;
        arguments.set(4, run.args.get())?;
        arguments.set(5, run.tools.get())?;
        arguments.set(6, run.max_parallel as f64)?;
        arguments.set(7, run.max_output_chars as f64)?;
        let spread: Function = ctx.eval("(install, list) => install(...list)")?;
        let helpers: Object = spread.call((ctx.eval::<Function, _>(BOOTSTRAP)?, arguments))?;
        let make_error: Function = helpers.get("makeError")?;
        *self.make_error.borrow_mut() = Some(Persistent::save(ctx, make_error));
        Ok(Persistent::save(ctx, helpers))
    }

    /// 事件循环：跑空微任务，看脚本有没有结果，再等宿主的回复或下一个定时器。
    fn drive(
        &self,
        promise: &Persistent<Promise<'static>>,
        helpers: &Helpers,
        max_output: usize,
        frames: &Receiver<Frame>,
    ) -> Result<Done, Failure> {
        loop {
            let state = self.context.with(|ctx| run_microtasks(&ctx, promise));
            // 内存到顶时整理结果本身也要内存；脚本已经跑完，放宽上限不会让它多用
            if !matches!(state, Ok(PromiseState::Pending)) {
                self.runtime
                    .set_memory_limit(MEMORY_LIMIT + MEMORY_HEADROOM);
                state?;
                return self
                    .context
                    .with(|ctx| settle(&ctx, promise, helpers, max_output));
            }
            // 微任务跑空了还没人处理的拒绝：这次执行失败，同 Node
            let unhandled = std::mem::take(&mut self.shared.borrow_mut().unhandled);
            if let Some((_, reason)) = unhandled.into_iter().next() {
                self.runtime
                    .set_memory_limit(MEMORY_LIMIT + MEMORY_HEADROOM);
                return Err(self.context.with(|ctx| match reason.restore(&ctx) {
                    Ok(reason) => describe(&ctx, helpers, reason),
                    Err(_) => Failure::out_of_memory(),
                }));
            }

            let due = self.shared.borrow().timers.keys().next().copied();
            let frame = match due {
                Some((at, _)) => frames.recv_timeout(at.saturating_duration_since(Instant::now())),
                None => frames.recv().map_err(|_| RecvTimeoutError::Disconnected),
            };
            match (frame, due) {
                (Ok(frame), _) => self.reply(&frame)?,
                (Err(RecvTimeoutError::Timeout), Some(key)) => {
                    let callback = self.shared.borrow_mut().timers.remove(&key);
                    if let Some(callback) = callback {
                        // 定时器回调抛的错没有人能接，丢掉，同旧实现
                        self.context.with(|ctx| {
                            let _ = callback
                                .restore(&ctx)
                                .and_then(|callback| callback.call::<_, ()>(()))
                                .catch(&ctx);
                        });
                    }
                }
                // 读输入的线程在读到头时直接退出进程，走不到这里
                (Err(_), _) => return Err(Failure::runtime("Error", "the host is gone")),
            }
        }
    }

    /// 把宿主的回复原样交给等它的回调。回调只解析 JSON 并了结一个 Promise，失败只会是内存不够。
    fn reply(&self, frame: &Frame) -> Result<(), Failure> {
        let Some(callback) = self.shared.borrow_mut().calls.remove(&frame.header.id) else {
            return Ok(());
        };
        self.context
            .with(|ctx| {
                callback
                    .restore(&ctx)?
                    .call::<_, ()>((frame.line.as_str(),))
                    .catch(&ctx)
                    .map_err(|_| Error::Unknown)
            })
            .map_err(|_| Failure::out_of_memory())
    }
}

impl Shared {
    fn log(&mut self, level: &str, text: &str) {
        if self.logs_truncated {
            return;
        }
        let mut entry = String::new();
        if !self.logs.is_empty() {
            entry.push('\n');
        }
        if !matches!(level, "log" | "info") {
            entry.push_str(&format!("[{level}] "));
        }
        entry.push_str(text);
        let (kept, cut) = truncate(&entry, self.max_logs.saturating_sub(self.logs_len));
        self.logs.push_str(kept);
        self.logs_len += kept.encode_utf16().count();
        self.logs_truncated = cut;
    }
}

/// 某个时区在某一刻的偏移（秒）。时区库编在程序里，进程锁住之后照样能查。
fn zone_offset(time: f64, zone: String) -> Option<f64> {
    let zone = jiff::tz::TimeZoneDatabase::bundled().get(&zone).ok()?;
    let at = jiff::Timestamp::from_millisecond(time as i64).ok()?;
    Some(f64::from(zone.to_offset(at).seconds()))
}

/// 引导脚本请宿主做的事，发出去的就是给宿主的一行（加上编号）。
#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "snake_case")]
enum Request {
    ListTools,
    ToolCall {
        name: String,
        arguments: String,
    },
    StateOp {
        action: String,
        #[serde(default)]
        key: String,
        #[serde(default)]
        value_json: Option<String>,
    },
}

/// 把脚本的请求发给宿主，记下回调等回复。
fn call_host<'js>(
    ctx: &Ctx<'js>,
    shared: &RefCell<Shared>,
    request: &Value<'js>,
    reply: Function<'js>,
) -> rquickjs::Result<()> {
    let request = request
        .as_string()
        .and_then(|text| text.to_string().ok())
        .and_then(|text| serde_json::from_str::<Request>(&text).ok());
    let Some(request) = request else {
        return reply.call((json!({ "ok": false, "error": "invalid request" }).to_string(),));
    };
    let id = {
        let mut shared = shared.borrow_mut();
        shared.next_call += 1;
        let id = shared.next_call;
        shared.calls.insert(id, Persistent::save(ctx, reply));
        id
    };
    write_frame(&match request {
        Request::ListTools => json!({ "type": "list_tools", "id": id }),
        Request::ToolCall { name, arguments } => {
            json!({ "type": "tool_call", "id": id, "name": name, "arguments": arguments })
        }
        Request::StateOp {
            action,
            key,
            value_json,
        } => {
            let mut frame = json!({ "type": "state_op", "id": id, "action": action, "key": key });
            if let Some(value) = value_json {
                frame["value_json"] = value.into();
            }
            frame
        }
    });
    Ok(())
}

/// 编译脚本并调用一次。编译失败是语法错误，调用本身失败（内存不够）是运行错误。
fn start<'js>(
    ctx: &Ctx<'js>,
    compiled: String,
    helpers: &Helpers,
) -> Result<Persistent<Promise<'static>>, Failure> {
    let mut options = EvalOptions::default();
    options.filename = Some("exec.ts".into());
    let script: Function = ctx
        .eval_with_options(compiled, options)
        .catch(ctx)
        .map_err(|error| match error {
            CaughtError::Exception(error) => {
                Failure::syntax(error.message().unwrap_or_else(|| "invalid syntax".into()))
            }
            // 脚本多写了右括号之类，拼起来的就不再是一个函数
            other => Failure::syntax(other.to_string()),
        })?;
    match script.call::<_, Promise>(()).catch(ctx) {
        Ok(promise) => Ok(Persistent::save(ctx, promise)),
        Err(CaughtError::Exception(error)) => Err(describe(ctx, helpers, error.into_value())),
        Err(other) => Err(internal(other)),
    }
}

/// 跑到脚本有结果或微任务空了为止。微任务自己失败只会是内存不够，此时脚本可能再也等不到结果。
fn run_microtasks(
    ctx: &Ctx<'_>,
    promise: &Persistent<Promise<'static>>,
) -> Result<PromiseState, Failure> {
    let promise = promise
        .clone()
        .restore(ctx)
        .map_err(|_| Failure::out_of_memory())?;
    let ended = promise.finish::<Value>();
    let _ = ctx.catch();
    match (promise.state(), ended) {
        (PromiseState::Pending, Err(Error::WouldBlock)) => Ok(PromiseState::Pending),
        (PromiseState::Pending, _) => Err(Failure::out_of_memory()),
        (state, _) => Ok(state),
    }
}

/// 取出脚本的结果：正常返回、`exit()`，或抛出的错误。
fn settle(
    ctx: &Ctx<'_>,
    promise: &Persistent<Promise<'static>>,
    helpers: &Helpers,
    max_output: usize,
) -> Result<Done, Failure> {
    let lost = |_| Failure::out_of_memory();
    let promise = promise.clone().restore(ctx).map_err(lost)?;
    let functions = helpers.clone().restore(ctx).map_err(lost)?;
    let value = match promise.result::<Value>() {
        Some(Ok(value)) => value,
        _ => {
            let error = ctx.catch();
            let call = |name: &str| -> rquickjs::Result<Value> {
                functions.get::<_, Function>(name)?.call((error.clone(),))
            };
            if call("isExitSignal").ok().and_then(|exit| exit.as_bool()) != Some(true) {
                return Err(describe(ctx, helpers, error));
            }
            call("exitValue").map_err(lost)?
        }
    };
    let returned: Returned = ask(ctx, helpers, "formatResult", value).unwrap_or_default();
    let nothing = Value::new_undefined(ctx.clone());
    let emitted: Emitted = ask(ctx, helpers, "collectEmitted", nothing).unwrap_or_default();
    // 引导脚本已经按上限截过；脚本改过内建对象时它的说法不作数，这里再守一次
    let (value_text, value_cut) = truncate(&returned.value_text, max_output);
    let (emitted_text, emitted_cut) = truncate(&emitted.text, max_output);
    Ok(Done {
        ok: true,
        has_value: returned.has_value,
        value_text: value_text.to_owned(),
        value_truncated: returned.value_truncated || value_cut,
        emitted_text: emitted_text.to_owned(),
        emitted_text_truncated: emitted.text_truncated || emitted_cut,
        images: emitted.images,
        ..Done::default()
    })
}

/// 调引导脚本的一个函数，它以 JSON 文本作答。
fn ask<'js, T: DeserializeOwned>(
    ctx: &Ctx<'js>,
    helpers: &Helpers,
    name: &str,
    value: Value<'js>,
) -> Option<T> {
    let functions = helpers.clone().restore(ctx).ok()?;
    let answer = functions
        .get::<_, Function>(name)
        .and_then(|function| function.call::<_, String>((value,)))
        .catch(ctx)
        .ok()?;
    serde_json::from_str(&answer).ok()
}

/// 把脚本抛出的东西整理成错误。`InternalError` 是 QuickJS 自己的叫法，脚本作者只认得标准错误名。
fn describe<'js>(ctx: &Ctx<'js>, helpers: &Helpers, thrown: Value<'js>) -> Failure {
    // 内存到顶、连错误对象都造不出来时引擎抛 null。脚本自己 `throw null` 分不出来，两种都说到
    if thrown.is_null() {
        return Failure::runtime(
            "RangeError",
            format!("{OUT_OF_MEMORY} (or it threw null itself)"),
        );
    }
    match ask::<Thrown>(ctx, helpers, "formatError", thrown) {
        None => Failure::out_of_memory(),
        Some(error) if error.name == "InternalError" && error.message == "out of memory" => {
            Failure::out_of_memory()
        }
        Some(error) => Failure {
            code: error.code.filter(|code| !code.is_empty()),
            ..Failure::runtime(
                match error.name.as_str() {
                    "InternalError" => "RangeError",
                    name => name,
                },
                error.message,
            )
        },
    }
}

/// 不是脚本造成的失败。
fn internal(error: CaughtError<'_>) -> Failure {
    Failure::runtime("Error", error.to_string())
}
