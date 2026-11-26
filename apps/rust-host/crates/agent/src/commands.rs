//! 宿主的命令表（0.12 的 `commands`）：TS 插件注册给用户用的斜杠命令，界面经宿主协议列出与执行，插件经 `ctx.commands` 也能。
//!
//! 命令不进模型的请求，执行前后在会话日志里记 `command/run`、`command/done`（只留日志，不开轮次，写法在 0.12 核对过的范围内：`args` 与 `text`
//! 总是写，没有时是空串）。处理函数在插件进程里，经注册的回调调用；处理函数不设超时，靠调用方取消与插件进程退出收场。
//!
//! 分两层（同 0.12）：全局的，与按 agent 注册的（盖住同名的全局命令），同一层里重名是错误。核心命令（`/goal`、`/compact`）与界面插件的
//! `slashCommands` 不在这张表里，重名时由界面让它们优先。

use std::collections::{BTreeMap, HashMap};
use std::sync::{Arc, Mutex, Weak};

use ftai_ext::{
    ApiError, COMMANDS_API, Callback, Caller, CommandDescriptor, CommandExecution,
    CommandRegistration, CommandResult, CommandRun, CommandsApi, CommandsChange, Registration,
};
use ftai_framework::Context;
use ftai_remote::{REMOTE, RemoteError};
use ftai_session::Event;
use futures::future::BoxFuture;
use futures::{FutureExt, StreamExt};
use serde::Deserialize;
use serde_json::{Value, json};
use tokio::sync::broadcast;

use crate::driving::writable;
use crate::engine::{Engine, LiveSession};

struct Entry {
    id: u64,
    descriptor: CommandDescriptor,
    record_input: bool,
    handler: Callback,
}

type Layer = BTreeMap<String, Arc<Entry>>;

#[derive(Default)]
struct Layers {
    next: u64,
    global: Layer,
    agents: HashMap<String, Layer>,
}

impl Layers {
    /// 这个会话看到的命令：全局的，被它自己这一层的同名命令盖住。
    fn view(&self, session_id: &str) -> Layer {
        let mut view = self.global.clone();
        if let Some(own) = self.agents.get(session_id) {
            view.extend(
                own.iter()
                    .map(|(name, entry)| (name.clone(), entry.clone())),
            );
        }
        view
    }
}

/// 一行斜杠命令的命令名与其后的原文（0.12 的 `parseCommand`）：`/` 后面是小写字母开头的名字，接着是空白或行尾。不是命令时为 None。
fn parse(line: &str) -> Option<(&str, &str)> {
    let rest = line.strip_prefix('/')?;
    let end = rest
        .find(|ch: char| {
            !(ch.is_ascii_lowercase() || ch.is_ascii_digit() || ch == '_' || ch == '-')
        })
        .unwrap_or(rest.len());
    let (name, input) = rest.split_at(end);
    let separated = input.is_empty() || input.starts_with([' ', '\t', '\n', '\r']);
    (valid_name(name) && separated).then_some((name, input))
}

fn valid_name(name: &str) -> bool {
    name.starts_with(|ch: char| ch.is_ascii_lowercase())
        && name
            .chars()
            .all(|ch| ch.is_ascii_lowercase() || ch.is_ascii_digit() || ch == '_' || ch == '-')
}

fn invalid(message: String) -> anyhow::Error {
    ApiError::new("COMMAND_INVALID", message).into()
}

fn validate(definition: &CommandRegistration) -> anyhow::Result<()> {
    let name = &definition.name;
    if !valid_name(name) {
        return Err(invalid(format!(
            "command name \"{name}\" must match /^[a-z][a-z0-9_-]*$/"
        )));
    }
    if definition.description.trim().is_empty() {
        return Err(invalid(format!(
            "command \"{name}\" description must not be empty"
        )));
    }
    if definition
        .input
        .as_ref()
        .is_some_and(|input| input.hint.trim().is_empty())
    {
        return Err(invalid(format!(
            "command \"{name}\" input hint must not be empty"
        )));
    }
    Ok(())
}

/// 一次执行的收尾：`command/run` 记下之后，不论怎样结束都要有配对的 `command/done`。调用方取消时 future 被丢掉，在这里记成失败。
struct Settle {
    session: Arc<LiveSession>,
    command_id: String,
    settled: bool,
}

impl Settle {
    fn record(&mut self, data: Value) -> anyhow::Result<()> {
        self.settled = true;
        self.session.record_one(Event::new("command/done", data))?;
        Ok(())
    }

    fn failed(&mut self, text: &str) -> anyhow::Result<()> {
        let data = json!({ "commandId": self.command_id, "kind": "error", "text": text });
        self.record(data)
    }
}

impl Drop for Settle {
    fn drop(&mut self) {
        if !self.settled
            && let Err(error) = self.failed("command aborted")
        {
            tracing::warn!("command/done append failed: {error:#}");
        }
    }
}

pub(crate) struct Commands {
    engine: Weak<Engine>,
    ctx: Context,
    layers: Mutex<Layers>,
    /// 宿主协议上的 `commands.watch`。
    changes: broadcast::Sender<()>,
}

impl Commands {
    /// 通知要等监听者，注册与撤销是同步的：另起任务，没有监听者时什么都不做。
    fn changed(&self) {
        let _ = self.changes.send(());
        if self.ctx.listened::<CommandsChange>() {
            let emitting = self.ctx.clone();
            self.ctx
                .spawn(async move { emitting.emit::<CommandsChange>(()).await });
        }
    }

    fn list(&self, session_id: &str) -> Vec<CommandDescriptor> {
        let layers = self.layers.lock().unwrap();
        let view = layers.view(session_id);
        view.values()
            .map(|entry| entry.descriptor.clone())
            .collect()
    }

    fn entry(&self, session_id: &str, name: &str) -> Option<Arc<Entry>> {
        self.layers
            .lock()
            .unwrap()
            .view(session_id)
            .get(name)
            .cloned()
    }

    /// 解析并执行一行命令（0.12 的 `execute`）：不是命令或没有这条命令时为 None，不记日志。
    async fn execute(
        &self,
        session_id: String,
        line: String,
    ) -> anyhow::Result<Option<CommandExecution>> {
        let Some((name, raw_input)) = parse(&line) else {
            return Ok(None);
        };
        let Some(entry) = self.entry(&session_id, name) else {
            return Ok(None);
        };
        let engine = self
            .engine
            .upgrade()
            .ok_or_else(|| anyhow::anyhow!("agent core is gone"))?;
        let session = writable(&engine, &session_id)?;
        let command_id = engine.mint_command_id();
        let args = if entry.record_input { raw_input } else { "" };
        session.record_one(Event::new(
            "command/run",
            json!({ "commandId": command_id, "name": name, "args": args, "source": { "kind": "user" } }),
        ))?;
        let mut settle = Settle {
            session,
            command_id: command_id.clone(),
            settled: false,
        };
        let invocation = CommandRun {
            command_id: command_id.clone(),
            session_id,
            raw_input: raw_input.to_owned(),
        };
        let reply = (entry.handler)(serde_json::to_value(invocation)?).await;
        let result = reply.and_then(|value| {
            serde_json::from_value::<CommandResult>(value).map_err(|error| {
                anyhow::anyhow!("command \"{name}\" returned an invalid result: {error}")
            })
        });
        let result = match result {
            Ok(result) => result,
            Err(error) => {
                let text = format!("{error:#}");
                settle.failed(&text)?;
                return Err(ApiError::new("COMMAND_FAILED", text).into());
            }
        };
        let done = match &result {
            CommandResult::Success {
                text,
                source_event_seq,
            } => {
                let mut done = json!({ "commandId": command_id, "kind": "success", "text": text.as_deref().unwrap_or_default() });
                if let Some(seq) = source_event_seq {
                    done["sourceEventSeq"] = (*seq).into();
                }
                done
            }
            CommandResult::Error { text } => {
                json!({ "commandId": command_id, "kind": "error", "text": text })
            }
        };
        settle.record(done)?;
        Ok(Some(CommandExecution { command_id, result }))
    }
}

/// `ctx.commands`。
struct Service(Arc<Commands>);

impl CommandsApi for Service {
    fn register(
        &self,
        registration: &Registration,
        agent: Option<String>,
        definition: CommandRegistration,
    ) -> anyhow::Result<()> {
        validate(&definition)?;
        let name = definition.name.clone();
        let table = self.0.clone();
        let id = {
            let mut layers = table.layers.lock().unwrap();
            layers.next += 1;
            let id = layers.next;
            let layer = match &agent {
                Some(agent) => layers.agents.entry(agent.clone()).or_default(),
                None => &mut layers.global,
            };
            if layer.contains_key(&name) {
                return Err(ApiError::new(
                    "COMMAND_DUPLICATE",
                    format!("command \"{name}\" is already registered"),
                )
                .into());
            }
            layer.insert(
                name.clone(),
                Arc::new(Entry {
                    id,
                    descriptor: CommandDescriptor {
                        definition_id: definition.definition_id,
                        name: name.clone(),
                        description: definition.description,
                        input: definition.input,
                    },
                    record_input: definition.record_input != Some(false),
                    handler: registration.callback.clone(),
                }),
            );
            id
        };
        // 随这项注册撤销（撤销注册、插件停用、插件进程退出），只摘自己这一项。在锁外挂上：作用域已经撤销时清理会就地运行
        let unregistering = table.clone();
        registration.scope.effect(move || {
            {
                let mut layers = unregistering.layers.lock().unwrap();
                let layer = match &agent {
                    Some(agent) => layers.agents.get_mut(agent),
                    None => Some(&mut layers.global),
                };
                if let Some(layer) = layer
                    && layer.get(&name).is_some_and(|entry| entry.id == id)
                {
                    layer.remove(&name);
                }
                if let Some(agent) = &agent
                    && layers.agents.get(agent).is_some_and(Layer::is_empty)
                {
                    layers.agents.remove(agent);
                }
            }
            unregistering.changed();
        });
        table.changed();
        Ok(())
    }

    fn list(
        &self,
        _caller: &Caller,
        session_id: String,
    ) -> BoxFuture<'static, anyhow::Result<Vec<CommandDescriptor>>> {
        let commands = self.0.list(&session_id);
        async move { Ok(commands) }.boxed()
    }

    fn find(
        &self,
        _caller: &Caller,
        session_id: String,
        name: String,
    ) -> BoxFuture<'static, anyhow::Result<Option<CommandDescriptor>>> {
        let found = self
            .0
            .entry(&session_id, &name)
            .map(|entry| entry.descriptor.clone());
        async move { Ok(found) }.boxed()
    }

    fn execute(
        &self,
        _caller: &Caller,
        session_id: String,
        line: String,
    ) -> BoxFuture<'static, anyhow::Result<Option<CommandExecution>>> {
        let table = self.0.clone();
        async move { table.execute(session_id, line).await }.boxed()
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ListParams {
    session_id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ExecuteParams {
    session_id: String,
    line: String,
}

/// 服务的稳定错误码带到宿主协议上，界面按它们分支。
fn remote_error(error: anyhow::Error) -> RemoteError {
    match error.downcast::<ApiError>() {
        Ok(error) => RemoteError::new(error.code, error.message),
        Err(error) => error.into(),
    }
}

/// 提供 `ctx.commands`，并在宿主协议上登记界面用的 `commands.*`。
pub(crate) fn provide(ctx: &Context, engine: &Arc<Engine>) -> anyhow::Result<()> {
    let table = Arc::new(Commands {
        engine: Arc::downgrade(engine),
        ctx: ctx.clone(),
        layers: Mutex::default(),
        changes: broadcast::channel(16).0,
    });
    let remote = ctx
        .get(REMOTE)
        .ok_or_else(|| anyhow::anyhow!("remote service is gone"))?;
    let shared = table.clone();
    remote.call(ctx, "commands.list", move |params: ListParams| {
        let commands = shared.list(&params.session_id);
        async move { Ok::<_, RemoteError>(commands) }
    })?;
    let shared = table.clone();
    remote.call(ctx, "commands.execute", move |params: ExecuteParams| {
        let table = shared.clone();
        async move {
            table
                .execute(params.session_id, params.line)
                .await
                .map_err(remote_error)
        }
    })?;
    // 连上时先推一次：断线重连之后界面据此重新读，不漏掉断线期间的变化
    let shared = table.clone();
    remote.stream(ctx, "commands.watch", move |(): ()| {
        let changes =
            futures::stream::unfold(shared.changes.subscribe(), |mut changes| async move {
                match changes.recv().await {
                    Ok(()) | Err(broadcast::error::RecvError::Lagged(_)) => Some(((), changes)),
                    Err(broadcast::error::RecvError::Closed) => None,
                }
            });
        futures::stream::once(async {})
            .chain(changes)
            .map(|()| Ok::<_, RemoteError>(json!({ "type": "changed" })))
    })?;
    // 对远程控制的控制端放开：输入框里的斜杠命令（docs/rust-host/remote-control.md「虚拟宿主协议连接」）
    remote.open_to_controllers(&["commands.list", "commands.execute", "commands.watch"])?;
    ctx.provide(
        COMMANDS_API,
        Arc::new(Service(table)) as Arc<dyn CommandsApi>,
    )?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn lines_parse_like_the_registry() {
        assert_eq!(parse("/deploy"), Some(("deploy", "")));
        assert_eq!(parse("/deploy  prod now"), Some(("deploy", "  prod now")));
        assert_eq!(parse("/a_b-c1\tx"), Some(("a_b-c1", "\tx")));
        for line in [
            "deploy",
            "/",
            "/Deploy",
            "/1a",
            "/de.ploy",
            " /deploy",
            "/deploy/x",
        ] {
            assert_eq!(parse(line), None, "{line}");
        }
    }

    #[test]
    fn an_agents_own_command_shadows_the_global_one() {
        let entry = |id: u64, description: &str| {
            Arc::new(Entry {
                id,
                descriptor: CommandDescriptor {
                    definition_id: None,
                    name: "x".into(),
                    description: description.into(),
                    input: None,
                },
                record_input: true,
                handler: Arc::new(|_| async { Ok(Value::Null) }.boxed()),
            })
        };
        let mut layers = Layers::default();
        layers.global.insert("x".into(), entry(1, "global"));
        layers
            .agents
            .entry("a".into())
            .or_default()
            .insert("x".into(), entry(2, "own"));
        assert_eq!(layers.view("a")["x"].descriptor.description, "own");
        assert_eq!(layers.view("b")["x"].descriptor.description, "global");
    }
}
