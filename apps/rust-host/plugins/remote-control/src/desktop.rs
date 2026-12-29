//! 手机端方法在宿主上的操作（[`Desktop`]），照 0.12 的 desktop.ts：
//!
//! - 新建会话：带了目录的只能是已登记项目的目录，建在那个项目里；没带的建在宿主的默认目录（与桌面新对话一致）。
//!   手机传来的 provider 配置与登录令牌不用（用桌面自己的登录与模型路由）。新版小程序的模型选择项来自桌面的模型目录
//!   （`remoteControl/models/list`），传路由名；旧版传的 provider 名经路由别名对到当前路由。都按模型目录校验，
//!   这台电脑上没有的用桌面的默认模型（不在目录里时用目录里第一个模型）。
//!   建好之后的步骤（标为远程会话、选模型、设权限）失败时把刚建的会话归档，不在宿主上留下手机看不到、侧栏也不列的空会话。
//! - 手机发起的每一轮按桌面端的默认权限模式设权限预设（与界面发送前的设置走同一条路）。
//! - 会话列表直接读核心的会话目录与工作区登记，排除子 agent、侧聊、已归档与空会话。
//! - 删除只允许手机建的会话，做成归档并停下它的工作。
//! - 手机发来的图片（data URL）作为这一轮的图片附件交给核心，准入与规范化同桌面发送；文件（data URL + 文件名）先上传换收据，
//!   再作为文件附件随这一轮发出。`thread/read` 在 `userMessage` 里给出文件名与大小（不回传文件内容）。`thread/read` 把用户消息里的图片读回
//!   data URL 放进 `userMessage`，从最近的往前、合计不超过 [`HISTORY_IMAGE_BUDGET`]，更早的只留文字。
//!
//! 与 0.12 的差别：`thread/read` 读整个日志（Rust 的会话整个在内存里，不分页），0.12 最多读最近 40 页 × 500 条消息。

use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Weak};

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;

use ftai_agent::attachments::{ATTACHMENTS, ImageRef};
use ftai_agent::catalog::SessionApp;
use ftai_agent::engine::{Engine, LiveSession, event_json, new_session_id};
use ftai_agent::interactions::{Answer, InteractionItem, Outcome};
use ftai_agent::models::{ModelCatalog, ModelSelection};
use ftai_agent::turn::{self, Mode, Prompt, PromptAttachment};
use ftai_agent::uploads::AttachmentInvalid;
use ftai_framework::Context;
use ftai_plugin_sessions::side_chat::SideChats;
use ftai_plugin_workspace::dirs::home_dir;
use ftai_plugin_workspace::registry::{WorkspaceRegistry, realpath_normalize};
use futures::future::BoxFuture;

use crate::health;
use crate::peer::consumer::PeerConsumer;
use crate::rpc::{
    Desktop, DesktopIndex, HostInfo, IndexProject, IndexSession, ModelChoice, PermissionMode,
    RPC_INVALID_PARAMS, RPC_INVALID_REQUEST, RemoteModel, RemoteModelDefault, RemoteModelProvider,
    RemoteModels, RpcError, ThreadInfo, TurnInput, TurnsSnapshot, WatchSeed,
};
use crate::service::{Account, Shared};
use crate::translate::{StreamAttempt, Turn, turns_from_events_with_streaming};

/// 旧版小程序的 provider 名 → 宿主的模型路由（基础路由）。
fn route_of(provider: &str) -> Option<&'static str> {
    match provider {
        "FTAI" => Some("ftai"),
        _ => None,
    }
}

/// 手机传来的 provider 名对到的路由：新版小程序按 `remoteControl/models/list` 传路由名本身，旧版经别名称转换。
fn route_for<'a, F>(catalog: &'a ModelCatalog, provider: &'a str, alias: F) -> Option<&'a str>
where
    F: Fn(&str) -> Option<&'static str>,
{
    match catalog.providers.iter().any(|entry| entry.name == provider) {
        true => Some(provider),
        false => alias(provider).or_else(|| route_of(provider)),
    }
}

/// 实际会用的默认模型：目录给的默认模型在目录里时用它，否则用目录里第一个模型（同界面的临时回落）；
/// 目录为空（还没登录、模型列表没拉到）时为 None。
pub fn usable_default(catalog: &ModelCatalog) -> Option<ModelSelection> {
    let listed = |default: &&ModelSelection| {
        catalog.providers.iter().any(|provider| {
            provider.subscription != Some(true)
                && provider.name == default.provider_name
                && provider
                    .models
                    .iter()
                    .any(|model| model.id == default.model)
        })
    };
    catalog
        .default_selection
        .as_ref()
        .filter(listed)
        .cloned()
        .or_else(|| {
            catalog
                .providers
                .iter()
                .filter(|provider| provider.subscription != Some(true))
                .find_map(|provider| {
                    provider.models.first().map(|model| ModelSelection {
                        provider_name: provider.name.clone(),
                        model: model.id.clone(),
                        reasoning_effort: None,
                    })
                })
        })
}

/// 手机端的模型选择项（`remoteControl/models/list`）：桌面的模型目录，与桌面模型选择器列的一致。
pub fn remote_models(catalog: &ModelCatalog) -> RemoteModels {
    RemoteModels {
        providers: catalog
            .providers
            .iter()
            .filter(|provider| provider.subscription != Some(true))
            .map(|provider| RemoteModelProvider {
                name: provider.name.clone(),
                display_name: provider.display_name.clone(),
                models: provider
                    .models
                    .iter()
                    .map(|model| RemoteModel {
                        id: model.id.clone(),
                        name: model.name.clone(),
                        reasoning_efforts: model.reasoning_efforts.clone(),
                        default_reasoning_effort: model.default_reasoning_effort.clone(),
                    })
                    .collect(),
            })
            .collect(),
        default: usable_default(catalog).map(|default| RemoteModelDefault {
            provider: default.provider_name,
            model: default.model,
        }),
    }
}

/// 手机的模型选择换成宿主的：provider 名对到路由，模型 id 在该路由的目录里找（带或不带 `<route>/` 前缀都尝试匹配）；
/// 只给了 provider 时用桌面的默认模型（属于这条路由时）或这条路由的第一个模型。
/// 这台电脑上没有的（模型下线、路由不可用等）用 [`usable_default`]，手机端显示的是实际用的模型；
/// 这台电脑上一个可用的模型都没有时为 None。
///
/// 手机选的思考强度只在最终用的就是这个模型、且它支持这个强度时带上；否则用模型自己的默认强度。
pub fn model_selection_for(catalog: &ModelCatalog, choice: &ModelChoice) -> Option<ModelSelection> {
    model_selection_for_with_alias(catalog, choice, route_of)
}

pub fn model_selection_for_with_alias<F>(
    catalog: &ModelCatalog,
    choice: &ModelChoice,
    alias: F,
) -> Option<ModelSelection>
where
    F: Fn(&str) -> Option<&'static str>,
{
    let mut selection = routed_selection(catalog, choice, alias)?;
    if let Some(effort) = &choice.reasoning_effort {
        let supported = catalog
            .providers
            .iter()
            .filter(|provider| provider.name == selection.provider_name)
            .flat_map(|provider| &provider.models)
            .any(|model| model.id == selection.model && model.reasoning_efforts.contains(effort));
        if supported {
            selection.reasoning_effort = Some(effort.clone());
        }
    }
    Some(selection)
}

fn routed_selection<F>(
    catalog: &ModelCatalog,
    choice: &ModelChoice,
    alias: F,
) -> Option<ModelSelection>
where
    F: Fn(&str) -> Option<&'static str>,
{
    if catalog.providers.iter().any(|row| {
        row.subscription == Some(true) && choice.model_provider.as_ref() == Some(&row.name)
    }) {
        return None;
    }
    let default = usable_default(catalog);
    let Some(route) = route_for(
        catalog,
        choice.model_provider.as_deref().unwrap_or("FTAI"),
        alias,
    ) else {
        return default;
    };
    let models = catalog
        .providers
        .iter()
        .find(|provider| provider.subscription != Some(true) && provider.name == route)
        .map_or(&[][..], |provider| &provider.models[..]);
    let selection = |model: &str| ModelSelection {
        provider_name: route.to_owned(),
        model: model.to_owned(),
        reasoning_effort: None,
    };
    let Some(first) = models.first() else {
        return default;
    };
    let Some(model) = &choice.model else {
        return default
            .filter(|default| default.provider_name == route)
            .or_else(|| Some(selection(&first.id)));
    };
    let prefix = format!("{route}/");
    let alternate = match model.strip_prefix(&prefix) {
        Some(bare) => bare.to_owned(),
        None => format!("{prefix}{model}"),
    };
    [model.as_str(), alternate.as_str()]
        .into_iter()
        .find(|id| models.iter().any(|entry| entry.id == *id))
        .map(selection)
        .or(default)
}

/// `thread/read` 读回图片的总字节数上限，与小程序一次发送的上限相同：两层 base64（JSON 里的 data URL、加密帧）之后约 14 MiB，
/// 在中转单条消息 16 MiB 的上限之内。
pub const HISTORY_IMAGE_BUDGET: u64 = 8 * 1024 * 1024;

/// 用户亲自发的消息里的图片，按消息 id 分组（`user/message` 的内容块 `{type: image, attachment}`）。
fn user_images(events: &[serde_json::Value]) -> HashMap<String, Vec<ImageRef>> {
    let mut images = HashMap::new();
    for event in events {
        let data = &event["data"];
        if event["type"] != "user/message" || data["source"]["kind"] != "user" {
            continue;
        }
        let refs: Vec<ImageRef> = data["content"]
            .as_array()
            .into_iter()
            .flatten()
            .filter(|block| block["type"] == "image")
            .filter_map(|block| serde_json::from_value(block["attachment"].clone()).ok())
            .collect();
        if let (false, Some(id)) = (refs.is_empty(), data["id"].as_str()) {
            images.insert(id.to_owned(), refs);
        }
    }
    images
}

/// 用户消息里的文件：消息 id → `{type: "file", name, bytes}`（只给手机显示文件名，不回传内容）。
fn user_files(events: &[serde_json::Value]) -> HashMap<String, Vec<serde_json::Value>> {
    let mut files = HashMap::new();
    for event in events {
        let data = &event["data"];
        if event["type"] != "user/message" || data["source"]["kind"] != "user" {
            continue;
        }
        let parts: Vec<_> = data["content"]
            .as_array()
            .into_iter()
            .flatten()
            .filter(|block| block["type"] == "file")
            .map(|block| {
                let file = &block["attachment"];
                serde_json::json!({ "type": "file", "name": file["name"], "bytes": file["bytes"] })
            })
            .collect();
        if let (false, Some(id)) = (parts.is_empty(), data["id"].as_str()) {
            files.insert(id.to_owned(), parts);
        }
    }
    files
}

/// 把用户消息里的文件名补进 `userMessage` 的 content。
fn attach_user_files(turns: &mut [Turn], events: &[serde_json::Value]) {
    let mut files = user_files(events);
    if files.is_empty() {
        return;
    }
    let items = turns.iter_mut().flat_map(|turn| turn.items.iter_mut());
    for item in items.filter(|item| item["type"] == "userMessage") {
        let Some(parts) = item["id"].as_str().and_then(|id| files.remove(id)) else {
            continue;
        };
        if let Some(content) = item["content"].as_array_mut() {
            content.extend(parts);
        }
    }
}

fn internal(error: impl std::fmt::Display) -> RpcError {
    RpcError::internal(error.to_string())
}

fn unavailable(session_id: &str, cause: Option<String>) -> RpcError {
    let message = match cause {
        Some(cause) => format!("thread {session_id} is not available: {cause}"),
        None => format!("thread {session_id} is not available"),
    };
    RpcError::new(RPC_INVALID_PARAMS, message)
}

/// 宿主一侧的手机端操作。
pub struct EngineDesktop {
    ctx: Context,
    engine: Weak<Engine>,
    registry: Weak<WorkspaceRegistry>,
    side_chats: Weak<SideChats>,
    account: Weak<dyn Account>,
    shared: Arc<Shared>,
    app_version: String,
    os: String,
    arch: String,
    unattended: bool,
    peer_tools: Option<Arc<PeerConsumer>>,
}

impl EngineDesktop {
    /// `ctx` 是插件的上下文：手机端请求的任务随它撤销。
    pub fn new(
        ctx: Context,
        engine: &Arc<Engine>,
        registry: &Arc<WorkspaceRegistry>,
        side_chats: &Arc<SideChats>,
        account: Weak<dyn Account>,
        shared: Arc<Shared>,
        app_version: String,
    ) -> EngineDesktop {
        EngineDesktop {
            ctx,
            engine: Arc::downgrade(engine),
            registry: Arc::downgrade(registry),
            side_chats: Arc::downgrade(side_chats),
            account,
            shared,
            app_version,
            os: std::env::consts::OS.to_owned(),
            arch: std::env::consts::ARCH.to_owned(),
            unattended: false,
            peer_tools: None,
        }
    }

    /// 标记无人值守模式（命令行安装的后台宿主），随 `initialize` 响应的 `hostInfo` 告知控制端。
    pub fn with_unattended(mut self, unattended: bool) -> EngineDesktop {
        self.unattended = unattended;
        self
    }

    /// 控制端共享来的工具登记在 `peer_tools`。
    pub fn with_peer_tools(mut self, peer_tools: Arc<PeerConsumer>) -> EngineDesktop {
        self.peer_tools = Some(peer_tools);
        self
    }

    fn engine(&self) -> Result<Arc<Engine>, RpcError> {
        self.engine
            .upgrade()
            .ok_or_else(|| RpcError::internal("the agent core is gone"))
    }

    fn registry(&self) -> Result<Arc<WorkspaceRegistry>, RpcError> {
        self.registry
            .upgrade()
            .ok_or_else(|| RpcError::internal("the workspace registry is gone"))
    }

    fn is_side_chat(&self, session_id: &str) -> bool {
        self.side_chats
            .upgrade()
            .is_some_and(|side_chats| side_chats.is_side_chat(session_id))
    }

    /// 在线的会话（不在内存里时读进来）。
    fn session(&self, engine: &Engine, session_id: &str) -> Result<Arc<LiveSession>, RpcError> {
        match engine.session(session_id) {
            Ok(Some(session)) => Ok(session),
            Ok(None) => Err(unavailable(
                session_id,
                Some(format!("session {session_id} does not exist")),
            )),
            Err(error) => Err(unavailable(session_id, Some(format!("{error:#}")))),
        }
    }

    /// 手机端会话列表里会有的会话（不是侧聊、子 agent，没有归档，不是外部应用声明不列出的）；其余的不让手机继续或读。
    fn listed_session(
        &self,
        engine: &Engine,
        session_id: &str,
    ) -> Result<Arc<LiveSession>, RpcError> {
        let archived = self
            .registry()?
            .snapshot()
            .map_err(|error| internal(error.message))?
            .archived_session_ids
            .iter()
            .any(|id| id == session_id);
        if archived || self.is_side_chat(session_id) {
            return Err(unavailable(session_id, None));
        }
        let session = self.session(engine, session_id)?;
        if session.header().origin.as_deref() == Some("subagent")
            || SessionApp::of(&session.viewed_events()).is_some_and(|app| !app.listed)
        {
            return Err(unavailable(session_id, None));
        }
        Ok(session)
    }

    /// 已登记项目的目录（按真实路径比）。
    fn project_at(&self, cwd: &str) -> Result<String, RpcError> {
        let not_a_project =
            || RpcError::new(RPC_INVALID_PARAMS, "cwd is not a project on this desktop");
        let path = realpath_normalize(cwd).map_err(|_| not_a_project())?;
        self.registry()?
            .snapshot()
            .map_err(|error| internal(error.message))?
            .workspaces
            .into_iter()
            .find(|workspace| workspace.path == path)
            .map(|workspace| workspace.workspace_id)
            .ok_or_else(not_a_project)
    }

    /// 远程操作与桌面界面共用账号模型的节流刷新；custom provider 随后从当前路由读，不另存副本。
    /// 拉取失败由账号插件按桌面端同一套规则处理，远程请求仍拿到这份最新目录。
    async fn refresh_models(&self) {
        if let Some(account) = self.account.upgrade() {
            account.refresh_models().await;
        }
    }

    /// 手机给了模型时换成宿主的选择；这台电脑上没有可用的模型时报错。
    async fn resolve_model(
        &self,
        engine: &Engine,
        choice: &ModelChoice,
    ) -> Result<Option<ModelSelection>, RpcError> {
        self.refresh_models().await;
        if choice.model_provider.is_none() && choice.model.is_none() {
            return Ok(None);
        }
        // 历史中的受限 provider 不在远控目录中，不能按未知 provider 逻辑回落到别的计费来源。
        if choice
            .model_provider
            .as_deref()
            .is_some_and(|id| engine.generator().routes.is_subscription(id))
        {
            return Err(internal("no model is available on this desktop"));
        }
        model_selection_for_with_alias(&engine.model_catalog(), choice, |name| {
            self.account
                .upgrade()
                .and_then(|account| account.legacy_route_alias(name))
        })
        .map(Some)
        .ok_or_else(|| internal("no model is available on this desktop"))
    }

    fn select_model(
        &self,
        engine: &Engine,
        session: &LiveSession,
        selection: Option<&ModelSelection>,
    ) -> Result<(), RpcError> {
        let Some(selection) = selection else {
            return Ok(());
        };
        engine
            .select_model(
                session,
                &selection.provider_name,
                &selection.model,
                selection.reasoning_effort.as_deref(),
            )
            .map_err(|error| internal(format!("{error:#}")))
    }

    /// 按桌面端的默认权限模式设这个会话的预设；界面还没告诉过默认模式时不动（用会话自己的）。
    fn apply_permission(&self, engine: &Engine, session: &LiveSession) -> Result<(), RpcError> {
        let Some(mode) = self.shared.permission_mode() else {
            return Ok(());
        };
        engine
            .set_permission_preset(session, mode.preset())
            .map_err(|error| internal(format!("could not set the permission preset: {error:#}")))
    }

    fn info(session: &LiveSession, selection: Option<&ModelSelection>) -> ThreadInfo {
        ThreadInfo {
            session_id: session.id.clone(),
            model: selection.map_or_else(String::new, |selection| selection.model.clone()),
            model_provider: selection
                .map_or_else(String::new, |selection| selection.provider_name.clone()),
            cwd: session.header().cwd.unwrap_or_default(),
        }
    }

    /// 给 `thread/read` 的用户消息补上图片（`{type: image, url: data URL}`，同小程序发来的形状）。从最近的消息往前读，
    /// 超出 [`HISTORY_IMAGE_BUDGET`] 后更早的不再读；读不出来的（附件丢失、损坏）跳过，不让整次读历史失败。
    async fn inline_user_images(&self, turns: &mut [Turn], events: &[serde_json::Value]) {
        let mut images = user_images(events);
        if images.is_empty() {
            return;
        }
        let Some(store) = self.ctx.get(ATTACHMENTS) else {
            return;
        };
        let mut budget = HISTORY_IMAGE_BUDGET;
        let items = turns
            .iter_mut()
            .rev()
            .flat_map(|turn| turn.items.iter_mut().rev());
        for item in items.filter(|item| item["type"] == "userMessage") {
            let Some(refs) = item["id"].as_str().and_then(|id| images.remove(id)) else {
                continue;
            };
            for image in refs {
                let Some(left) = budget.checked_sub(image.bytes) else {
                    return;
                };
                match store.read_image(&image).await {
                    Ok(bytes) => {
                        budget = left;
                        let url = format!(
                            "data:{};base64,{}",
                            image.media_type.as_str(),
                            STANDARD.encode(bytes)
                        );
                        if let Some(content) = item["content"].as_array_mut() {
                            content.push(serde_json::json!({ "type": "image", "url": url }));
                        }
                    }
                    Err(error) => tracing::debug!(
                        "remote-control: reading image {}: {error}",
                        image.attachment_id
                    ),
                }
            }
        }
    }
}

impl Desktop for EngineDesktop {
    fn app_version(&self) -> &str {
        &self.app_version
    }

    async fn host_info(&self) -> Option<HostInfo> {
        let info = HostInfo {
            app_version: self.app_version.clone(),
            os: self.os.clone(),
            arch: self.arch.clone(),
            local_ip: crate::api::detect_local_ip(),
            unattended: self.unattended,
            home_dir: home_dir().map(|home| home.to_string_lossy().into_owned()),
            default_dir: self
                .engine()
                .ok()
                .map(|engine| engine.default_cwd().to_string_lossy().into_owned()),
            ..HostInfo::default()
        };
        Some(health::describe(info).await)
    }

    fn peer_tools(&self) -> Option<Arc<PeerConsumer>> {
        self.peer_tools.clone()
    }

    async fn start_thread(
        &self,
        choice: ModelChoice,
        cwd: Option<String>,
    ) -> Result<ThreadInfo, RpcError> {
        let engine = self.engine()?;
        let workspace = cwd.map(|cwd| self.project_at(&cwd)).transpose()?;
        let selection = self.resolve_model(&engine, &choice).await?;
        let id = new_session_id();
        let session = match workspace {
            Some(workspace) => engine
                .create_in_workspace(&id, &workspace, None)
                .await
                .map_err(|error| internal(error.message))?,
            None => engine
                .create(&id, None)
                .await
                .map_err(|error| internal(format!("{error:#}")))?,
        };
        let prepared = (|| {
            self.shared
                .mark_remote(&id)
                .map_err(|error| internal(format!("{error:#}")))?;
            self.select_model(&engine, &session, selection.as_ref())?;
            self.apply_permission(&engine, &session)
        })();
        if let Err(error) = prepared {
            // 手机收到的是失败、拿不到这个会话的 id，以后也不会再用它；留着只会是一个空会话，桌面上打开了也看不出出过错
            let archived = match self.registry() {
                Ok(registry) => registry
                    .archive_session(&id, true)
                    .await
                    .map(|_| ())
                    .map_err(|error| error.message),
                Err(error) => Err(error.message),
            };
            if let Err(message) = archived {
                tracing::warn!(
                    "remote-control: could not archive {id} after thread/start failed: {message}"
                );
            }
            return Err(error);
        }
        Ok(EngineDesktop::info(&session, selection.as_ref()))
    }

    async fn resume_thread(
        &self,
        session_id: String,
        choice: ModelChoice,
    ) -> Result<ThreadInfo, RpcError> {
        let engine = self.engine()?;
        let session = self.listed_session(&engine, &session_id)?;
        let selection = self.resolve_model(&engine, &choice).await?;
        self.select_model(&engine, &session, selection.as_ref())?;
        Ok(EngineDesktop::info(&session, selection.as_ref()))
    }

    async fn read_turns(&self, session_id: String) -> Result<Vec<Turn>, RpcError> {
        self.read_turns_snapshot(session_id)
            .await
            .map(|snapshot| snapshot.turns)
    }

    async fn read_turns_snapshot(&self, session_id: String) -> Result<TurnsSnapshot, RpcError> {
        let engine = self.engine()?;
        let session = self.listed_session(&engine, &session_id)?;
        let (raw_events, raw_streaming) = session.view_snapshot();
        let cwd = session.header().cwd.unwrap_or_default();
        drop(session);
        let through_seq = raw_events.last().map_or(-1, |event| event.seq as i64);
        let events: Vec<_> = raw_events.iter().map(event_json).collect();
        let streaming: Vec<_> = raw_streaming
            .into_iter()
            .map(|(id, turn, step, text, through_index)| StreamAttempt {
                id,
                turn,
                step,
                text,
                through_index,
            })
            .collect();
        let mut turns = turns_from_events_with_streaming(&session_id, &cwd, &events, &streaming);
        attach_user_files(&mut turns, &events);
        self.inline_user_images(&mut turns, &events).await;
        Ok(TurnsSnapshot {
            turns,
            through_seq: Some(through_seq),
        })
    }

    async fn start_turn(&self, session_id: String, input: TurnInput) -> Result<(), RpcError> {
        let engine = self.engine()?;
        self.refresh_models().await;
        let session = self.session(&engine, &session_id)?;
        self.apply_permission(&engine, &session)?;
        drop(session);
        let mut attachments = Vec::new();
        // 文件先存进附件存储换这个会话的收据（同桌面发送前的上传），再随这一轮带上收据
        for file in input.files {
            let bytes = STANDARD
                .decode(&file.data)
                .map_err(|_| RpcError::new(RPC_INVALID_PARAMS, "file data is not valid base64"))?;
            let staged = engine
                .upload_file(
                    &session_id,
                    futures::stream::iter([Ok::<_, std::io::Error>(bytes)]),
                    Some(&file.name),
                )
                .await
                .map_err(|error| match error.code.as_str() {
                    // 大小、存储这类附件问题原样给手机
                    "session/attachment-invalid" => {
                        RpcError::new(RPC_INVALID_PARAMS, error.message)
                    }
                    _ => internal(error.message),
                })?;
            attachments.push(PromptAttachment::File {
                receipt_id: staged.receipt_id,
            });
        }
        attachments.extend(
            input
                .images
                .into_iter()
                .map(|image| PromptAttachment::Image {
                    media_type: image.media_type,
                    data: image.data,
                    name: None,
                }),
        );
        turn::prompt(
            &engine,
            Prompt {
                session_id,
                request_id: input
                    .request_id
                    .unwrap_or_else(|| uuid::Uuid::new_v4().to_string()),
                // 只发附件时不放空文本块
                texts: (!input.text.is_empty())
                    .then_some(input.text)
                    .into_iter()
                    .collect(),
                attachments,
                setup: None,
                mode: Mode::Queue,
                client_time_zone: None,
            },
        )
        .await
        .map_err(|error| match error.downcast_ref::<AttachmentInvalid>() {
            // 图片格式、大小或尺寸不被接受：是手机的参数问题，说明原样给手机
            Some(invalid) => RpcError::new(RPC_INVALID_PARAMS, invalid.message.clone()),
            None => internal(format!("{error:#}")),
        })
    }

    fn interrupt_turn(&self, session_id: &str) {
        if let Some(engine) = self.engine.upgrade()
            && let Err(error) = turn::cancel(&engine, session_id)
        {
            tracing::debug!("remote-control: interrupting {session_id}: {error:#}");
        }
    }

    async fn models(&self) -> Result<RemoteModels, RpcError> {
        // 手机可以轮询这个接口：账号清单按桌面的节流刷新，custom provider 每次取当前目录。
        self.refresh_models().await;
        Ok(remote_models(&self.engine()?.model_catalog()))
    }

    async fn desktop_index(&self) -> Result<DesktopIndex, RpcError> {
        let engine = self.engine()?;
        let snapshot = self
            .registry()?
            .snapshot()
            .map_err(|error| internal(error.message))?;
        // 会话目录会读盘，不在异步任务里直接调
        let rows = tokio::task::spawn_blocking(move || engine.catalog())
            .await
            .map_err(internal)?;
        let mut project_of = HashMap::new();
        for workspace in &snapshot.workspaces {
            for id in &workspace.session_ids {
                project_of.insert(id.clone(), workspace.workspace_id.clone());
            }
        }
        let archived: HashSet<&String> = snapshot.archived_session_ids.iter().collect();
        let mut sessions: Vec<IndexSession> = rows
            .into_iter()
            .filter(|row| {
                !row.blank
                    && row.app.as_ref().is_none_or(|app| app.listed)
                    && !archived.contains(&row.id)
                    && !self.is_side_chat(&row.id)
            })
            .map(|row| IndexSession {
                thread_id: row.id.clone(),
                title: row.title.unwrap_or_default(),
                project_id: project_of.get(&row.id).cloned(),
                cwd: row.cwd,
                // 核心不单记会话的创建时间，同 0.12 用最近活动时间
                created_at: row.updated_at,
                updated_at: row.updated_at,
                remote: self.shared.is_remote(&row.id),
                id: row.id,
            })
            .collect();
        sessions.sort_by(|a, b| b.updated_at.cmp(&a.updated_at));
        Ok(DesktopIndex {
            projects: snapshot
                .workspaces
                .into_iter()
                .map(|workspace| IndexProject {
                    id: workspace.workspace_id,
                    name: workspace.title,
                    folder_path: workspace.path,
                })
                .collect(),
            sessions,
            permission_mode: self.shared.permission_mode(),
            available: true,
        })
    }

    fn update_permission_mode(&self, mode: PermissionMode) -> Result<(), RpcError> {
        self.shared
            .set_permission_mode(mode)
            .map(|_| ())
            .map_err(internal)
    }

    async fn delete_session(&self, session_id: String) -> Result<(), RpcError> {
        if !self.shared.is_remote(&session_id) {
            return Err(RpcError::new(
                RPC_INVALID_REQUEST,
                "this session was created on the desktop and cannot be deleted remotely",
            ));
        }
        self.registry()?
            .archive_session(&session_id, true)
            .await
            .map(|_| ())
            .map_err(|error| internal(error.message))
    }

    fn watch_seed(&self, session_id: &str) -> Option<WatchSeed> {
        let session = self.engine.upgrade()?.session(session_id).ok().flatten()?;
        let (events, raw_streaming) = session.view_snapshot();
        let through = events.last().map_or(-1, |event| event.seq as i64);
        let start = events
            .iter()
            .rposition(|event| event.kind == "turn/start")
            .unwrap_or(events.len());
        let streaming = raw_streaming
            .into_iter()
            .map(|(id, turn, step, text, through_index)| StreamAttempt {
                id,
                turn,
                step,
                text,
                through_index,
            })
            .collect();
        Some(WatchSeed {
            cwd: session.header().cwd.unwrap_or_default(),
            events: events[start..].iter().map(event_json).collect(),
            through,
            streaming,
        })
    }

    fn pending_interactions(&self, session_id: &str) -> Vec<InteractionItem> {
        self.engine.upgrade().map_or_else(Vec::new, |engine| {
            engine.interactions().pending_for_session(session_id)
        })
    }

    fn respond(&self, id: &str, outcome: Outcome) -> bool {
        self.engine
            .upgrade()
            .is_some_and(|engine| engine.interactions().respond(id, outcome))
    }

    fn answer(&self, id: &str, answers: Option<Vec<Answer>>) -> bool {
        self.engine
            .upgrade()
            .is_some_and(|engine| engine.interactions().answer(id, answers))
    }

    fn watched_changed(&self) {
        self.shared.changed();
    }

    fn spawn(&self, task: BoxFuture<'static, ()>) {
        self.ctx.spawn(task);
    }

    fn host_protocol(&self) -> Option<Arc<ftai_remote::Remote>> {
        self.ctx.get(ftai_remote::REMOTE)
    }
}
