//! Agent 预设（同 dsh 的 `agentPresets`）：有名字的一份组合。内置的是 `ftai`（不换任何
//! 东西），插件注册的预设可以换掉身份段、收起模型能看到的工具；注册它的插件在这个预设上的注册只对这个预设的会话生效（插件进程
//! 按 [`Presets::admits`] 过滤）。
//!
//! - 会话建立时定下预设，记进会话头的 `agentPreset`；第一轮之前可以换，记一条 `agent-preset/selected`（dsh 的同名事件，0.12 认得），
//!   之后锁定。子 agent 与分叉出的会话沿用来源的会话头，预设跟着走。
//! - 预设不在了（注册它的插件停用、卸载）的会话照常能看，不能接着对话：发送与开轮报 `agent-preset/not-found`，装回插件后恢复。
//! - 默认预设只由用户改（设置页），存在 `FTAI_HOST_HOME/agent-presets.json`；选的预设不在时新会话用 `ftai`。
//! - 身份段与工具的收起按会话套在工具注册表上（按 agent 的段遮蔽同名的全局段、按 agent 的过滤），挂在预设那项注册的作用域
//!   下面：预设撤销时一起撤掉，会话卸下时也撤掉。

use std::collections::{BTreeMap, HashMap};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, Weak};

use anyhow::Context as _;
use ftai_ext::{
    AgentPresetDefinition, AgentPresetRoster, AgentPresetRow, AgentPresetsApi, ApiError,
    BUILTIN_PRESET, Caller, PromptSection, Registration,
};
use ftai_framework::Context;
use ftai_remote::RemoteError;
use ftai_session::{Event, Header};
use futures::FutureExt;
use futures::future::BoxFuture;
use serde::{Deserialize, Serialize};
use serde_json::json;
use tokio::sync::watch;

use crate::engine::{Engine, LiveSession};
use crate::prompt::{PERSONA_PREFIX_ORDER, PERSONA_SECTION};
use crate::registry::ToolRegistry;

/// 第一轮之前换预设时记的事件（dsh 0.2.1 起的 `agent-preset/selected`，数据是 `{ agentPreset }`）。
pub const SELECTED_EVENT: &str = "agent-preset/selected";
/// 用户选的默认预设存在宿主数据目录的这个文件里。
const DEFAULT_FILE: &str = "agent-presets.json";

/// 会话记下的预设：最后一次 `agent-preset/selected`，没有时是会话头的，都没有（导入的旧会话）时是内置的。
pub fn recorded(header: &Header, events: &[Event]) -> String {
    events
        .iter()
        .rev()
        .find(|event| event.kind == SELECTED_EVENT)
        .and_then(|event| event.data["agentPreset"].as_str())
        .or(header.agent_preset.as_deref())
        .unwrap_or(BUILTIN_PRESET)
        .to_owned()
}

/// 插件注册的一个预设。`generation` 区分同一个 id 先后两次注册，撤销旧的那次不误删新的。
struct Registered {
    definition: AgentPresetDefinition,
    plugin: Option<String>,
    scope: Context,
    generation: u64,
}

/// 内存里的一个会话用的预设，与套在它上面的组合。
struct Bound {
    preset: String,
    top_level: bool,
    /// 套上的身份段与工具过滤挂在这里；预设是内置的、或预设不在时为 None。
    composition: Option<Context>,
}

#[derive(Default)]
struct State {
    definitions: BTreeMap<String, Registered>,
    sessions: HashMap<String, Bound>,
    selected_default: Option<String>,
    generation: u64,
}

#[derive(Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct DefaultFile {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    default: Option<String>,
}

pub struct Presets {
    file: PathBuf,
    state: Mutex<State>,
    /// 名册变了（注册、撤销、改默认）：界面据此重新取。
    changed: watch::Sender<u64>,
}

fn not_found(preset: &str, available: Vec<String>) -> RemoteError {
    RemoteError::new(
        "agent-preset/not-found",
        format!("agent preset \"{preset}\" is not available"),
    )
    .with_details(json!({ "agentPreset": preset, "available": available }))
}

fn invalid(preset: &str, reason: &str) -> ApiError {
    ApiError::new(
        "agent-preset/invalid",
        format!("agent preset \"{preset}\": {reason}"),
    )
    .with_details(json!({ "agentPreset": preset, "reason": reason }))
}

impl Presets {
    pub fn new(data_home: &Path) -> Presets {
        let file = data_home.join(DEFAULT_FILE);
        // 读不出时当作没选过：新会话用内置的，用户在设置里重选一次就写回
        let selected_default = std::fs::read(&file)
            .ok()
            .and_then(|bytes| serde_json::from_slice::<DefaultFile>(&bytes).ok())
            .and_then(|file| file.default);
        Presets {
            file,
            state: Mutex::new(State {
                selected_default,
                ..State::default()
            }),
            changed: watch::Sender::new(0),
        }
    }

    fn available(state: &State, preset: &str) -> bool {
        preset == BUILTIN_PRESET || state.definitions.contains_key(preset)
    }

    fn ids(state: &State) -> Vec<String> {
        std::iter::once(BUILTIN_PRESET.to_owned())
            .chain(state.definitions.keys().cloned())
            .collect()
    }

    fn default_of(state: &State) -> String {
        state
            .selected_default
            .clone()
            .filter(|preset| Presets::available(state, preset))
            .unwrap_or_else(|| BUILTIN_PRESET.to_owned())
    }

    fn notify(&self) {
        self.changed.send_modify(|version| *version += 1);
    }

    /// 名册变了的通知。
    pub fn watch(&self) -> watch::Receiver<u64> {
        self.changed.subscribe()
    }

    /// 名册：内置的在最前，其余按 `order`（没给的在后）、id。
    pub fn roster(&self) -> AgentPresetRoster {
        let state = self.state.lock().unwrap();
        let default_id = Presets::default_of(&state);
        let mut registered: Vec<&Registered> = state.definitions.values().collect();
        registered.sort_by(|a, b| {
            let order = |entry: &Registered| entry.definition.order.unwrap_or(i32::MAX);
            order(a)
                .cmp(&order(b))
                .then(a.definition.id.cmp(&b.definition.id))
        });
        let builtin = AgentPresetRow {
            id: BUILTIN_PRESET.to_owned(),
            name: None,
            description: None,
            order: None,
            is_default: default_id == BUILTIN_PRESET,
            builtin: true,
            plugin: None,
        };
        let presets = std::iter::once(builtin)
            .chain(registered.into_iter().map(|entry| AgentPresetRow {
                id: entry.definition.id.clone(),
                name: entry.definition.name.clone(),
                description: entry.definition.description.clone(),
                order: entry.definition.order,
                is_default: entry.definition.id == default_id,
                builtin: false,
                plugin: entry.plugin.clone(),
            }))
            .collect();
        AgentPresetRoster {
            presets,
            default_id,
            selected_default: state.selected_default.clone(),
        }
    }

    /// 新会话的预设：给了的要在名册里，不给时用默认的。
    pub(crate) fn for_new_session(&self, requested: Option<&str>) -> Result<String, RemoteError> {
        let state = self.state.lock().unwrap();
        match requested {
            Some(preset) if Presets::available(&state, preset) => Ok(preset.to_owned()),
            Some(preset) => Err(not_found(preset, Presets::ids(&state))),
            None => Ok(Presets::default_of(&state)),
        }
    }

    /// 用户改默认预设（设置页）：要在名册里。写进 `agent-presets.json`。
    pub fn set_default(&self, preset: &str) -> Result<(), RemoteError> {
        {
            let mut state = self.state.lock().unwrap();
            if !Presets::available(&state, preset) {
                return Err(not_found(preset, Presets::ids(&state)));
            }
            state.selected_default = Some(preset.to_owned());
        }
        let file = DefaultFile {
            default: Some(preset.to_owned()),
        };
        let temporary = self.file.with_extension("json.tmp");
        serde_json::to_vec_pretty(&file)
            .map_err(anyhow::Error::from)
            .and_then(|bytes| Ok(std::fs::write(&temporary, bytes)?))
            .and_then(|()| Ok(std::fs::rename(&temporary, &self.file)?))
            .with_context(|| format!("write {}", self.file.display()))
            .map_err(RemoteError::internal)?;
        self.notify();
        Ok(())
    }

    /// 这个会话此刻的预设；不在内存里时为 None（插件进程的过滤只问内存里的会话：注册只在它们身上生效）。
    pub fn preset_of(&self, session: &str) -> Option<String> {
        let state = self.state.lock().unwrap();
        state
            .sessions
            .get(session)
            .map(|bound| bound.preset.clone())
    }

    /// 这个会话在不在这个预设里（插件在预设上的注册据此只对这些会话生效）。
    pub fn admits(&self, preset: &str, session: &str) -> bool {
        let state = self.state.lock().unwrap();
        state
            .sessions
            .get(session)
            .is_some_and(|bound| bound.preset == preset)
    }

    /// 会话用的预设在不在：不在时不能接着对话。
    pub fn ensure_available(&self, session: &LiveSession) -> Result<(), RemoteError> {
        let preset = self
            .preset_of(&session.id)
            .unwrap_or_else(|| BUILTIN_PRESET.to_owned());
        let state = self.state.lock().unwrap();
        if Presets::available(&state, &preset) {
            return Ok(());
        }
        Err(not_found(&preset, Presets::ids(&state)))
    }

    /// 会话进了内存：记下它的预设，套上组合。
    pub(crate) fn bind(
        &self,
        registry: &Arc<ToolRegistry>,
        session: &str,
        header: &Header,
        events: &[Event],
    ) {
        let preset = recorded(header, events);
        self.rebind(registry, session, preset, header.delegation_depth == 0);
    }

    /// 会话卸下或撤下：撤掉套上的组合。
    pub(crate) fn unbind(&self, session: &str) {
        let removed = self.state.lock().unwrap().sessions.remove(session);
        if let Some(composition) = removed.and_then(|bound| bound.composition) {
            composition.dispose();
        }
    }

    /// 把会话绑到预设上：撤掉之前套的，按预设的定义套上新的（内置的、或预设不在时什么都不套）。往工具注册表里套在锁外做：
    /// 注册表查按会话的过滤时会回来问 [`Presets::admits`]。
    fn rebind(&self, registry: &Arc<ToolRegistry>, session: &str, preset: String, top_level: bool) {
        let (previous, definition) = {
            let mut state = self.state.lock().unwrap();
            let previous = state
                .sessions
                .insert(
                    session.to_owned(),
                    Bound {
                        preset: preset.clone(),
                        top_level,
                        composition: None,
                    },
                )
                .and_then(|bound| bound.composition);
            let definition = state.definitions.get(&preset).map(|entry| {
                (
                    entry.definition.clone(),
                    entry.scope.clone(),
                    entry.generation,
                )
            });
            (previous, definition)
        };
        if let Some(previous) = previous {
            previous.dispose();
        }
        let Some((definition, scope, generation)) = definition else {
            return;
        };
        let composition = compose(registry, &definition, &scope, session, top_level);
        let mut state = self.state.lock().unwrap();
        // 套的时候会话换了预设、预设撤销或换了一次注册：这一份作废
        let current = state
            .definitions
            .get(&preset)
            .is_some_and(|entry| entry.generation == generation);
        match state.sessions.get_mut(session) {
            Some(bound) if current && bound.preset == preset && bound.composition.is_none() => {
                bound.composition = Some(composition);
            }
            _ => {
                drop(state);
                composition.dispose();
            }
        }
    }

    /// 第一轮之前换预设：记 `agent-preset/selected`，换掉套上的组合。
    pub fn select(
        &self,
        engine: &Engine,
        session: &LiveSession,
        preset: &str,
    ) -> Result<String, RemoteError> {
        let current = self
            .preset_of(&session.id)
            .unwrap_or_else(|| BUILTIN_PRESET.to_owned());
        {
            let state = self.state.lock().unwrap();
            if !Presets::available(&state, preset) {
                return Err(not_found(preset, Presets::ids(&state)));
            }
        }
        if session.started() {
            return Err(RemoteError::new(
                "agent-preset/locked",
                format!("session {} has already started a turn", session.id),
            )
            .with_details(json!({ "sessionId": session.id, "agentPreset": current })));
        }
        if current == preset {
            return Ok(current);
        }
        engine
            .open_for_writing(session)
            .and_then(|()| {
                session.record(vec![Event::new(
                    SELECTED_EVENT,
                    json!({ "agentPreset": preset }),
                )])
            })
            .map_err(RemoteError::from)?;
        let top_level = session.header().delegation_depth == 0;
        self.rebind(&engine.registry, &session.id, preset.to_owned(), top_level);
        Ok(preset.to_owned())
    }

    /// 插件注册预设：随注册的作用域撤销。内存里已经在用这个 id 的会话（之前撤销过、插件重新启用）当场套上。
    fn register(
        self: &Arc<Self>,
        registry: &Arc<ToolRegistry>,
        registration: &Registration,
        definition: AgentPresetDefinition,
    ) -> anyhow::Result<()> {
        let id = definition.id.clone();
        if id.trim().is_empty() {
            return Err(invalid(&id, "the id must not be empty").into());
        }
        if definition
            .persona
            .as_deref()
            .is_some_and(|persona| persona.trim().is_empty())
        {
            return Err(invalid(&id, "the persona must not be empty").into());
        }
        let generation = {
            let mut state = self.state.lock().unwrap();
            if Presets::available(&state, &id) {
                return Err(invalid(&id, "the id is already taken").into());
            }
            state.generation += 1;
            let generation = state.generation;
            state.definitions.insert(
                id.clone(),
                Registered {
                    definition,
                    plugin: registration.caller.plugin.clone(),
                    scope: registration.scope.clone(),
                    generation,
                },
            );
            generation
        };
        // 内存里已经在用这个 id 的会话（插件停用后又启用）当场套上
        let waiting: Vec<(String, bool)> = {
            let state = self.state.lock().unwrap();
            state
                .sessions
                .iter()
                .filter(|(_, bound)| bound.preset == id)
                .map(|(session, bound)| (session.clone(), bound.top_level))
                .collect()
        };
        for (session, top_level) in waiting {
            self.rebind(registry, &session, id.clone(), top_level);
        }
        let presets = Arc::downgrade(self);
        registration.scope.effect(move || {
            if let Some(presets) = presets.upgrade() {
                presets.unregister(&id, generation);
            }
        });
        self.notify();
        Ok(())
    }

    fn unregister(&self, id: &str, generation: u64) {
        {
            let mut state = self.state.lock().unwrap();
            if state
                .definitions
                .get(id)
                .is_none_or(|entry| entry.generation != generation)
            {
                return;
            }
            state.definitions.remove(id);
            // 套上的组合挂在注册的作用域下面，随它撤掉；会话仍记着这个预设，等它回来
            for bound in state.sessions.values_mut() {
                if bound.preset == id {
                    bound.composition = None;
                }
            }
        }
        self.notify();
    }
}

/// 按预设的定义给一个会话套上组合：身份段（只给顶层会话，子 agent 照旧按委派给的身份）与工具过滤。挂在预设注册的作用域下面。
fn compose(
    registry: &Arc<ToolRegistry>,
    definition: &AgentPresetDefinition,
    scope: &Context,
    session: &str,
    top_level: bool,
) -> Context {
    let ctx = scope.child(&format!("agent-preset:{session}"));
    if let Some(persona) = definition.persona.as_ref().filter(|_| top_level) {
        registry.section(
            &ctx,
            Some(session),
            PromptSection {
                name: PERSONA_SECTION.to_owned(),
                order: PERSONA_PREFIX_ORDER,
                text: persona.clone(),
            },
        );
    }
    if let Some(tools) = definition
        .tools
        .clone()
        .filter(|tools| tools.allow.is_some() || tools.deny.is_some())
        && let Err(error) = registry.restrict(&ctx, session, tools)
    {
        tracing::warn!(
            preset = definition.id,
            session,
            "agent preset tool filter not applied: {error:#}"
        );
    }
    ctx
}

/// `agentPresets` 服务：不持有引擎（服务存在插件框架里，引擎也持有框架的上下文）。
pub(crate) struct Service(pub(crate) Weak<Engine>);

impl Service {
    fn engine(&self) -> anyhow::Result<Arc<Engine>> {
        self.0.upgrade().context("the agent core is gone")
    }
}

fn done<T: Send + 'static>(value: anyhow::Result<T>) -> BoxFuture<'static, anyhow::Result<T>> {
    async move { value }.boxed()
}

impl AgentPresetsApi for Service {
    fn list(&self, _caller: &Caller) -> BoxFuture<'static, anyhow::Result<AgentPresetRoster>> {
        done(self.engine().map(|engine| engine.presets.roster()))
    }

    fn preset_of(
        &self,
        _caller: &Caller,
        session_id: String,
    ) -> BoxFuture<'static, anyhow::Result<Option<String>>> {
        done(
            self.engine()
                .and_then(|engine| engine.session_preset(&session_id)),
        )
    }

    fn select(
        &self,
        _caller: &Caller,
        session_id: String,
        agent_preset: String,
    ) -> BoxFuture<'static, anyhow::Result<String>> {
        done(self.engine().and_then(|engine| {
            let session = engine.session(&session_id)?.ok_or_else(|| {
                ApiError::new(
                    "session/not-found",
                    format!("session {session_id} not found"),
                )
            })?;
            Ok(engine.presets.select(&engine, &session, &agent_preset)?)
        }))
    }

    fn register(
        &self,
        registration: &Registration,
        definition: AgentPresetDefinition,
    ) -> anyhow::Result<()> {
        let engine = self.engine()?;
        engine
            .presets
            .register(&engine.registry, registration, definition)
    }
}
