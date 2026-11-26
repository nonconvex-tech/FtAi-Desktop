//! 给 TS 插件的 `shell`（0.12 的 `ctx.shell`），用核心 bash 的跑法（crate::shell::process）：环境清洗、进程组、输出留尾与 10 分钟上限都相同。
//!
//! - 必须过沙箱：不收调用方的策略。带 `execution`（进行中工具调用的 token）时按这次调用定下的模式；不带时是插件自己的动作，
//!   按部署默认的模式（[`Policy::deployment_default`]，同 `ctx.fs`、同 0.12），断网照旧。完全访问只可能来自那次调用所在的会话。
//!   不经 `sandbox/unconfined`：命令规则的 allow 是用户放给模型的命令，不放给插件。
//! - 不弹审批：带调用的在工具入口已经审过；不带调用的是插件自己的动作，插件与用户同权（信任在安装时给出）。命令规则里
//!   forbidden 的这里也拒绝（`sandbox/shell-command`）。
//! - Windows 上命令不进沙箱（核心的 pwsh 靠逐条审批把关，这里没有审批）：受限的模式报 `SANDBOX_UNAVAILABLE`，只有完全访问的调用能跑，用 pwsh。
//! - 生命：`execute` 这个流就是命令的生命，流被丢掉（插件中止、停用或插件进程退出）即停下，不用另外的句柄表撑到插件卸载。命令结束时记录随之放掉，
//!   剩下的输出放进 `finished`，之后的读取由 SDK 用这份答复，宿主不替结束了的命令留东西。

use std::collections::{BTreeMap, HashMap};
use std::path::Path;
use std::sync::{Arc, Mutex, Weak};

use ftai_ext::{
    ApiError, Caller, SHELL_API, ShellApi, ShellCollectedOutput, ShellCommandCheck,
    ShellCommandPoint, ShellCommandRequest, ShellCommandSpec, ShellExpiryPolicy, ShellFailure,
    ShellFrame, ShellOutcome, ShellProcessRead, ShellProcessStatus, ShellSandboxInfo,
};
use ftai_framework::Context;
use futures::StreamExt;
use futures::future::BoxFuture;
use futures::stream::{self, BoxStream};

use super::process::{self, Expiry, Failure, Sandboxing, ShellProcess, ShellSpec, Status};
use super::{Shell, pwsh_argv, pwsh_executable};
use crate::engine::Engine;
use crate::permissions::SandboxMode;
use crate::sandbox::Policy;
use crate::sandbox::api::execution_policy;

pub(crate) fn provide(ctx: &Context, engine: &Arc<Engine>) -> anyhow::Result<()> {
    let running: Running = Arc::default();
    let live = running.clone();
    // 宿主退出：立即结束还在跑的整组。流被丢掉时只发 SIGTERM、宽限期后再杀，进程退出时等不到宽限期
    ctx.effect(move || {
        for entry in live.lock().unwrap().values() {
            entry.process.kill_now();
        }
    });
    ctx.provide(
        SHELL_API,
        Arc::new(Service {
            engine: Arc::downgrade(engine),
            running,
        }) as Arc<dyn ShellApi>,
    )?;
    Ok(())
}

/// 这个平台跑命令用的 shell。
fn platform_shell() -> Shell {
    if cfg!(windows) {
        Shell::Pwsh
    } else {
        Shell::Bash
    }
}

fn invalid(message: impl Into<String>) -> anyhow::Error {
    ApiError::new("invalid_params", message).into()
}

/// 校验时限，超过上限的按上限。
fn checked_timeout(timeout_ms: f64) -> anyhow::Result<f64> {
    if !timeout_ms.is_finite() || timeout_ms <= 0.0 {
        return Err(invalid(format!(
            "invalid timeoutMs: expected a positive number, got {timeout_ms}"
        )));
    }
    Ok(timeout_ms.min(process::MAX_TIMEOUT_MS))
}

/// 还在跑的命令，按 `started` 给的 id。
type Running = Arc<Mutex<HashMap<String, Arc<Entry>>>>;

struct Entry {
    /// 起命令的插件：别的插件读不到、停不了它。
    owner: Option<String>,
    process: Arc<ShellProcess>,
    timeout_ms: f64,
    /// stdout 与 stderr 读到的位置（0.12 的 `readOutput` 是消费式的）。
    cursor: Mutex<(u64, u64)>,
}

impl Entry {
    /// 上一次读取之后的输出，stderr 在标出的一节里（0.12 的 `readOutput`）。起不来时 stderr 上是原因。
    fn read(&self) -> ShellProcessRead {
        let sources = self.process.sources();
        let mut cursor = self.cursor.lock().unwrap();
        let (out, err) = (sources[0].read(cursor.0), sources[1].read(cursor.1));
        *cursor = (out.next_offset, err.next_offset);
        let mut delta = out.text;
        if !err.text.is_empty() {
            if !delta.is_empty() && !delta.ends_with('\n') {
                delta.push('\n');
            }
            delta.push_str("[stderr]\n");
            delta.push_str(&err.text);
        }
        ShellProcessRead {
            delta,
            lossy: out.lossy || err.lossy,
            stdout_spill_path: out.spill_path,
            stderr_spill_path: err.spill_path,
        }
    }
}

/// 流里拿着的这条命令：流被丢掉时停下它、放掉记录。已经结束的命令 `kill` 什么也不做。
struct Live {
    id: String,
    entry: Arc<Entry>,
    running: Running,
}

impl Drop for Live {
    fn drop(&mut self) {
        self.entry.process.kill();
        // 还在 SIGTERM 的宽限期里：记录留到进程真的退出。宿主这时退出，补 SIGKILL 的任务随运行时没了，
        // 只有 `kill_now` 看得到它，否则忽略 SIGTERM 的命令会活过应用退出
        let (process, running, id) = (
            self.entry.process.clone(),
            self.running.clone(),
            self.id.clone(),
        );
        tokio::spawn(async move {
            process.finished().await;
            running.lock().unwrap().remove(&id);
        });
    }
}

impl Live {
    /// 等命令结束，给出全部事实。先摘记录再读剩下的：之后的 `readOutput` 报 `shell/not-running`，每个字节只交出一次。
    async fn finish(self) -> ShellOutcome {
        let process = self.entry.process.clone();
        process.finished().await;
        self.running.lock().unwrap().remove(&self.id);
        let rest = self.entry.read();
        let timeout_ms = self.entry.timeout_ms;
        let status = match process.status() {
            Status::Running => ShellProcessStatus::Running,
            Status::Completed => ShellProcessStatus::Completed,
            Status::Killed => ShellProcessStatus::Killed,
        };
        let sandbox = process.sandbox().map(|outcome| ShellSandboxInfo {
            mode: outcome.mode.into(),
            denied: outcome.denied,
            runner_failed: outcome.runner_failed,
        });
        let empty = || ShellCollectedOutput {
            text: String::new(),
            truncated: false,
            spill_path: None,
        };
        match process.result().await {
            Ok(run) => ShellOutcome {
                status,
                exit_code: run.exit_code,
                signal: run.signal,
                timed_out: run.timed_out,
                timeout_ms,
                stdout: collected(run.stdout),
                stderr: collected(run.stderr),
                sandbox,
                failure: None,
                rest,
            },
            Err(failure) => ShellOutcome {
                status,
                exit_code: process.exit_code(),
                signal: process.signal(),
                timed_out: false,
                timeout_ms,
                stdout: empty(),
                stderr: empty(),
                sandbox,
                failure: Some(match failure {
                    Failure::Spawn(message) => ShellFailure {
                        code: "SPAWN_FAILED".to_owned(),
                        message,
                    },
                    Failure::Unavailable(message) => ShellFailure {
                        code: "SANDBOX_UNAVAILABLE".to_owned(),
                        message,
                    },
                }),
                rest,
            },
        }
    }
}

fn collected(output: process::StreamOutput) -> ShellCollectedOutput {
    ShellCollectedOutput {
        text: output.text,
        truncated: output.truncated,
        spill_path: output.spill_path,
    }
}

/// 运行器在沙箱外启动，这些变量在围住之前就生效：调用方给的预加载库会在运行器里先跑起来。
fn affects_the_runner(key: &str) -> bool {
    let upper = key.to_uppercase();
    upper.starts_with("LD_") || upper.starts_with("DYLD_")
}

/// 程序在宿主的 PATH 上的位置。起进程时按子进程的 PATH 找程序，调用方给的 PATH 不能换掉运行器。
fn on_host_path(program: &str) -> Option<String> {
    std::env::split_paths(&std::env::var_os("PATH")?)
        .map(|dir| dir.join(program))
        .find(|path| path.is_file())
        .map(|path| path.to_string_lossy().into_owned())
}

/// 这条命令的启动参数：完全访问原样跑，其余包进运行器。
async fn launch(
    engine: &Engine,
    command: &str,
    policy: Policy,
) -> anyhow::Result<(Vec<String>, Option<Sandboxing>)> {
    if policy.mode == SandboxMode::DangerFullAccess {
        let argv = match platform_shell() {
            Shell::Pwsh => pwsh_argv(&pwsh_executable(), command),
            Shell::Bash => vec!["bash".to_owned(), "-c".to_owned(), command.to_owned()],
        };
        return Ok((argv, None));
    }
    let plain = vec!["bash".to_owned(), "-c".to_owned(), command.to_owned()];
    let (mut argv, sandbox) = super::confined(engine, plain, policy).await;
    match &sandbox {
        // 包不起来就不起进程，绝不回退成不围（Windows 现状）
        Some(Sandboxing {
            runner: Err(message),
            ..
        }) => return Err(ApiError::new("SANDBOX_UNAVAILABLE", message.clone()).into()),
        Some(Sandboxing {
            runner: Ok(Some(_)),
            ..
        }) => {
            if let Some(program) = on_host_path(&argv[0]) {
                argv[0] = program;
            }
        }
        _ => {}
    }
    Ok((argv, sandbox))
}

/// 环境变量的层次同 0.12：关颜色与分页的覆盖，调用方的，最后是宿主管的 `FTAI_*`（调用方盖不掉）。没有会话时不给会话 id。
fn command_env(
    shell: Shell,
    data_home: &Path,
    session: Option<&str>,
    caller: Option<BTreeMap<String, String>>,
) -> Vec<(String, String)> {
    let (managed, mut env): (Vec<_>, Vec<_>) =
        super::shell_env(shell, data_home, session.unwrap_or_default())
            .into_iter()
            .partition(|(key, _)| key.starts_with("FTAI_"));
    env.extend(caller.into_iter().flatten());
    env.extend(
        managed
            .into_iter()
            .filter(|(key, _)| session.is_some() || key != "FTAI_SESSION_ID"),
    );
    env
}

struct Service {
    engine: Weak<Engine>,
    running: Running,
}

/// 起命令。规格是调用方给的，这里全部重新校验：`resolve` 不是必经之路。
async fn start(
    engine: Weak<Engine>,
    running: Running,
    owner: Option<String>,
    spec: ShellCommandSpec,
) -> anyhow::Result<Live> {
    let engine = engine
        .upgrade()
        .ok_or_else(|| anyhow::anyhow!("the agent core is gone"))?;
    let timeout_ms = checked_timeout(spec.timeout_ms)?;
    if spec.command.trim().is_empty() {
        return Err(invalid("invalid command: expected a non-empty string"));
    }
    if !Path::new(&spec.workdir).is_absolute() {
        return Err(invalid("the working directory must be an absolute path"));
    }
    let (policy, session) = match &spec.execution {
        Some(token) => {
            let (policy, session) = execution_policy(&engine, token)?;
            (policy, Some(session))
        }
        None => (Policy::deployment_default(&engine), None),
    };
    if policy.mode != SandboxMode::DangerFullAccess
        && let Some(key) = spec
            .env
            .iter()
            .flatten()
            .map(|(key, _)| key)
            .find(|key| affects_the_runner(key))
    {
        return Err(invalid(format!(
            "environment variable {key} would load code into the sandbox runner before it confines the command"
        )));
    }
    let shell = platform_shell();
    let check = ShellCommandCheck {
        shell: shell.name().to_owned(),
        command: spec.command.clone(),
    };
    let denied = engine
        .ctx
        .waterfall::<ShellCommandPoint, _, _>(check, |_| async { None })
        .await;
    if let Some(error) = denied {
        return Err(error.into());
    }
    let (argv, sandbox) = launch(&engine, &spec.command, policy).await?;
    let process = process::spawn(&ShellSpec {
        argv,
        workdir: spec.workdir,
        timeout_ms,
        // 只有 `kill`：10 分钟上限不能关，见 ShellExpiryPolicy
        expiry: Expiry::Kill,
        env: command_env(shell, &engine.data_home, session.as_deref(), spec.env),
        sandbox,
        stdin: spec.stdin,
    });
    let id = uuid::Uuid::new_v4().to_string();
    let entry = Arc::new(Entry {
        owner,
        process,
        timeout_ms,
        cursor: Mutex::new((0, 0)),
    });
    running.lock().unwrap().insert(id.clone(), entry.clone());
    Ok(Live { id, entry, running })
}

impl Service {
    /// 这个插件起的、还在跑的命令。
    fn entry(&self, caller: &Caller, id: &str) -> Option<Arc<Entry>> {
        let running = self.running.lock().unwrap();
        running
            .get(id)
            .filter(|entry| entry.owner == caller.plugin)
            .cloned()
    }
}

impl ShellApi for Service {
    fn resolve(
        &self,
        _caller: &Caller,
        request: ShellCommandRequest,
    ) -> BoxFuture<'static, anyhow::Result<ShellCommandSpec>> {
        let engine = self.engine.upgrade();
        Box::pin(async move {
            let engine = engine.ok_or_else(|| anyhow::anyhow!("the agent core is gone"))?;
            let timeout_ms = checked_timeout(
                request
                    .timeout_ms
                    .unwrap_or(platform_shell().default_timeout_ms()),
            )?;
            // 只读地取工作目录：不是工具入口，目录不在了也不改写会话，起不来时由 `result()` 报
            let cwd = match &request.execution {
                Some(token) => {
                    let (_, session) = execution_policy(&engine, token)?;
                    let session = crate::driving::existing(&engine, &session)?;
                    engine.working_directory(&session)
                }
                None => engine.default_cwd().to_path_buf(),
            };
            Ok(ShellCommandSpec {
                workdir: super::resolve_workdir(request.workdir.as_deref(), &cwd.to_string_lossy()),
                command: request.command,
                timeout_ms,
                on_expiry: ShellExpiryPolicy::Kill,
                stdin: request.stdin,
                env: request.env,
                execution: request.execution,
            })
        })
    }

    fn execute(
        &self,
        caller: &Caller,
        spec: ShellCommandSpec,
    ) -> BoxStream<'static, anyhow::Result<ShellFrame>> {
        enum Stage {
            Start(ShellCommandSpec),
            Wait(Live),
            Done,
        }
        let (engine, running, owner) = (
            self.engine.clone(),
            self.running.clone(),
            caller.plugin.clone(),
        );
        stream::unfold(Stage::Start(spec), move |stage| {
            let (engine, running, owner) = (engine.clone(), running.clone(), owner.clone());
            async move {
                match stage {
                    Stage::Start(spec) => match start(engine, running, owner, spec).await {
                        Ok(live) => {
                            let id = live.id.clone();
                            Some((Ok(ShellFrame::Started { id }), Stage::Wait(live)))
                        }
                        Err(error) => Some((Err(error), Stage::Done)),
                    },
                    Stage::Wait(live) => {
                        let outcome = live.finish().await;
                        Some((Ok(ShellFrame::Finished { outcome }), Stage::Done))
                    }
                    Stage::Done => None,
                }
            }
        })
        .boxed()
    }

    fn read_output(
        &self,
        caller: &Caller,
        id: String,
    ) -> BoxFuture<'static, anyhow::Result<ShellProcessRead>> {
        let entry = self.entry(caller, &id);
        Box::pin(async move {
            let entry = entry.ok_or_else(|| {
                ApiError::new("shell/not-running", format!("command {id} is not running"))
            })?;
            Ok(entry.read())
        })
    }

    fn kill(&self, caller: &Caller, id: String) -> BoxFuture<'static, anyhow::Result<bool>> {
        let entry = self.entry(caller, &id);
        Box::pin(async move { Ok(entry.is_some_and(|entry| entry.process.kill())) })
    }
}
