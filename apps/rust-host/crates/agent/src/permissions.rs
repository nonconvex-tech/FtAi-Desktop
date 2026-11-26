//! 会话的权限预设（0.12 的 `permission-presets`，预设表同组合包的 permission 行）：预设是沙箱模式与审批策略两个开关的组合，
//! 会话日志里各自一条事件（`permission/preset`、`sandbox/mode`、`approval/policy`），都只进日志，模型看不到。
//!
//! - 打开会话时补齐（0.12 的 pinInitialPermission）：全新的会话写默认预设与它的两个开关；缺开关的会话补上缺的。
//!   0.12 按部署默认（workspace-write、ask）补，Rust 早先写的会话只有 `permission/preset`，按默认补会把「请求批准」
//!   放宽成可写工作区，所以这里按记下的预设补，认不出的预设按最严的 read-only、ask 补（失败关闭）。
//! - 发送前对齐界面选的预设（0.12 界面每次运行前执行 `/permission <预设>`）：预设变了记预设，开关变了记开关；审批策略变了
//!   另给模型一条用户消息，排进下一步、不唤醒（同 0.12 `user-approval` 的 setPolicy 经 `agent.inject`）。
//! - 插件也能切（`ctx.permissionPresets.set`、`ctx.approval.setPolicy`，见 [`Service`] 与 `Engine::set_approval_policy`）：走同一条路径，
//!   事件上多一个可选的 `plugin` 留痕（`permission/preset`、`approval/policy`），给模型的通知不说是用户改的，也不出现插件名。
//!   界面的工具栏随目录同步（只有三档）；`workspace-write` 与 `setPolicy` 造成的组合工具栏显示不了，用户下一次从界面发送时被当前档覆盖。
//! - 当前预设（0.12 的 derive）：最后选的预设两个开关仍与当前一致时就是它，否则按表的顺序找开关一致的，都不一致时是 `custom`。
//!   例外是委派给子 agent 的「替我审批」：审批策略由委派固定为 never（子 agent 不弹用户卡），提权仍由审查者审查，沙箱与
//!   预设一致时仍是 guardian（见 [`Knobs::derive`]）。
//! - 生效的权限（[`Permissions`]，0.12 的 sandboxPolicy.resolve 与审批的生效策略）：没有记录的开关取部署默认；认不出的模式
//!   按只读、认不出的策略按 ask（失败关闭）。可写根是会话建立时的目录，不随换目录变（同 0.12）。
//! - 运行环境里的文件策略段（110）与审批策略段（115），改写自 0.12 的 `sandbox-policy` 与 `user-approval`：产品里不出现
//!   旧宿主的名字，审批段按会话实际由谁批准给一段说明（见 [`approval_context`]）。紧跟文件策略段的是 0.12 sandbox 插件的
//!   `ftai:sandbox`（111，见 crate::sandbox::context）。

use std::path::{Path, PathBuf};
use std::sync::{Arc, Weak};

use ftai_ext::{ApiError, PermissionCatalog, PresetOption, PresetSpec};
use ftai_framework::Context;
use futures::future::BoxFuture;
use serde_json::{Value, json};

use ftai_session::Event;

use crate::engine::Engine;
use crate::registry::{Assemble, PromptContext, ToolRegistry};

/// 预设表（组合包 cordis.patch.yml 的 permission 行，按声明顺序）：名字、沙箱模式、审批策略。
const PRESETS: [(&str, &str, &str); 4] = [
    ("read-only", "read-only", "ask"),
    ("workspace-write", "workspace-write", "ask"),
    ("guardian", "workspace-write", "ask"),
    ("danger-full-access", "danger-full-access", "never"),
];
/// 部署默认的沙箱模式（0.12 的 `base`：没有设部署的权限模式时 workspace-write）与审批策略（不是完全访问时 ask）。
const DEFAULT_MODE: &str = "workspace-write";
const DEFAULT_POLICY: &str = "ask";
/// 两个开关都没有记录过的全新会话用的预设（0.12 按默认开关推出的那个）。
const DEFAULT_PRESET: &str = "workspace-write";
/// 不是预设时的名字（0.12 的 CUSTOM_PRESET）。
pub const CUSTOM: &str = "custom";
/// 「完全访问」的预设名。
pub const FULL_ACCESS_PRESET: &str = "danger-full-access";

/// 日志折叠出的开关（0.12 的 `permissions` 投影）。
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Knobs {
    pub preset: Option<String>,
    pub sandbox: Option<String>,
    pub approval: Option<String>,
    /// 最后一次的审批策略是委派子 agent 时固定的（`source: delegation`）。
    pub delegated_approval: bool,
    /// 会话由种子复制而来（`session/end-seed`）。
    pub seeded: bool,
}

impl Knobs {
    pub fn fold(events: &[Event]) -> Knobs {
        let mut knobs = Knobs::default();
        for event in events {
            knobs.apply(event);
        }
        knobs
    }

    /// 折进一条事件（会话目录逐条折叠时用）。
    pub fn apply(&mut self, event: &Event) {
        let text = |key: &str| event.data[key].as_str().map(str::to_owned);
        match event.kind.as_str() {
            "permission/preset" => self.preset = text("preset"),
            "sandbox/mode" => self.sandbox = text("mode"),
            "approval/policy" => {
                self.approval = text("policy");
                self.delegated_approval = event.data["source"] == "delegation";
            }
            "session/end-seed" => self.seeded = true,
            _ => {}
        }
    }

    fn effective(&self) -> (&str, &str) {
        (
            self.sandbox.as_deref().unwrap_or(DEFAULT_MODE),
            self.approval.as_deref().unwrap_or(DEFAULT_POLICY),
        )
    }

    /// 当前的预设名，没有对得上的预设时是 [`CUSTOM`]。
    pub fn derive(&self) -> &str {
        let current = self.effective();
        if let Some(name) = &self.preset
            && spec(name).is_some_and(|spec| spec == current)
        {
            return name;
        }
        // 委派给子 agent 的「替我审批」：只有审批策略被委派改成 never，审查照旧，仍算 guardian。只认这一种，其余预设的
        // 子 agent 审批关闭，照常按开关推（多半是 custom）。
        let guardian = crate::approval::GUARDIAN_PRESET;
        if self.delegated_approval
            && self.preset.as_deref() == Some(guardian)
            && spec(guardian).is_some_and(|(sandbox, _)| sandbox == current.0)
        {
            return guardian;
        }
        PRESETS
            .iter()
            .find(|(_, sandbox, approval)| (*sandbox, *approval) == current)
            .map_or(CUSTOM, |(name, _, _)| name)
    }
}

fn spec(name: &str) -> Option<(&'static str, &'static str)> {
    PRESETS
        .iter()
        .find(|(preset, _, _)| *preset == name)
        .map(|(_, sandbox, approval)| (*sandbox, *approval))
}

/// 会话生效的审批策略（日志里的写法）。
pub(crate) fn effective_policy(events: &[Event]) -> String {
    Knobs::fold(events).effective().1.to_owned()
}

/// 部署默认的审批策略。
pub(crate) fn default_policy() -> ftai_ext::ApprovalPolicy {
    policy_of(DEFAULT_POLICY)
}

/// 日志里的写法换成接口的取值；认不出的按 ask（同 [`Permissions::of`]）。
pub(crate) fn policy_of(text: &str) -> ftai_ext::ApprovalPolicy {
    match text {
        "never" => ftai_ext::ApprovalPolicy::Never,
        _ => ftai_ext::ApprovalPolicy::Ask,
    }
}

/// 部署默认的沙箱模式。
pub(crate) fn default_mode() -> SandboxMode {
    SandboxMode::parse(DEFAULT_MODE)
}

/// 审批策略变了时给模型的消息（`events` 是变了之后的日志）。用运行环境审批段的说法，不把 ask、never 这样的内部取值交给模型。
/// `by_plugin` 时不说是用户改的，也不写是哪个插件：模型要照做的只是新的审批方式。
pub(crate) fn policy_notice(events: &[Event], by_plugin: bool) -> Value {
    let knobs = Knobs::fold(events);
    notice_of(&knobs, by_plugin)
}

fn notice_of(knobs: &Knobs, by_plugin: bool) -> Value {
    let now = if knobs.effective().1 == "never" {
        "approval is now turned off"
    } else if knobs.derive() == crate::approval::GUARDIAN_PRESET {
        "approval is now automatic"
    } else {
        "approval now comes from the user"
    };
    let by = if by_plugin { "" } else { " (by the user)" };
    crate::prompt::user_message(
        &format!("The approval policy changed{by}: {now}. Follow the current runtime context."),
        json!({ "kind": "user-approval" }),
    )
}

/// 预设的沙箱模式与审批策略；认不出的预设名报错（同 `/permission` 的 unknown preset）。
pub(crate) fn known(preset: &str) -> anyhow::Result<(&'static str, &'static str)> {
    spec(preset).ok_or_else(|| {
        anyhow::anyhow!(
            "unknown preset \"{preset}\" (available: {})",
            PRESETS.map(|(name, _, _)| name).join(", ")
        )
    })
}

/// 沙箱模式（0.12 的 `sandbox` 的 SandboxMode）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SandboxMode {
    ReadOnly,
    WorkspaceWrite,
    DangerFullAccess,
}

impl SandboxMode {
    /// 日志里的写法；认不出的按只读（失败关闭）。
    pub fn parse(text: &str) -> SandboxMode {
        match text {
            "workspace-write" => SandboxMode::WorkspaceWrite,
            "danger-full-access" => SandboxMode::DangerFullAccess,
            _ => SandboxMode::ReadOnly,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            SandboxMode::ReadOnly => "read-only",
            SandboxMode::WorkspaceWrite => "workspace-write",
            SandboxMode::DangerFullAccess => "danger-full-access",
        }
    }
}

/// 审批策略（0.12 的 `user-approval` 的 ApprovalPolicy）：`never` 时要审批的操作直接拒绝。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ApprovalPolicy {
    Ask,
    Never,
}

/// 会话此刻生效的权限。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Permissions {
    /// 当前预设名，对不上任何预设时是 [`CUSTOM`]。
    pub preset: String,
    pub mode: SandboxMode,
    pub policy: ApprovalPolicy,
    /// 工作区可写模式下的可写根：会话建立时的目录，没有时是宿主的默认目录。
    pub workspace_root: PathBuf,
}

impl Permissions {
    /// 是否允许通过审批申请提权（「替我审批」由审查者把关，其余预设在审批策略非 never 时可申请）。
    pub fn escalation_available(&self) -> bool {
        self.policy != ApprovalPolicy::Never || self.preset == crate::approval::GUARDIAN_PRESET
    }

    /// 这次操作按会话的常设模式围（没有提权时）。
    pub fn sandbox(&self) -> crate::sandbox::Policy {
        crate::sandbox::Policy {
            mode: self.mode,
            workspace_root: self.workspace_root.clone(),
        }
    }

    pub fn of(header_cwd: Option<&str>, default_cwd: &Path, events: &[Event]) -> Permissions {
        let knobs = Knobs::fold(events);
        let (mode, policy) = knobs.effective();
        Permissions {
            preset: knobs.derive().to_owned(),
            mode: SandboxMode::parse(mode),
            policy: if policy == "never" {
                ApprovalPolicy::Never
            } else {
                ApprovalPolicy::Ask
            },
            workspace_root: header_cwd.map_or_else(|| default_cwd.to_path_buf(), PathBuf::from),
        }
    }
}

/// 运行环境段的位置（0.12 的 `system-prompt` 的 CONTEXT_ORDERS：SANDBOX_POLICY、APPROVAL_POLICY）。
const SANDBOX_POLICY_ORDER: i32 = 110;
const APPROVAL_POLICY_ORDER: i32 = 115;

/// 文件策略段（改写自 0.12 的 `sandbox-policy` 的 renderPolicyContext，去掉旧宿主的名字）。
/// `read-only` 下按会话是否支持审批提权决定是否引导重试；`workspace-write` 明确可写根固定在会话初始目录，不随工作目录切换移动。
fn policy_context(permissions: &Permissions) -> String {
    match permissions.mode {
        SandboxMode::ReadOnly if permissions.escalation_available() => {
            "Current file policy: read-only. File tools and sandboxed commands cannot modify files. Do not refuse a required change because of this policy alone: try the tool normally and follow the denial and escalation guidance it returns.".into()
        }
        SandboxMode::ReadOnly => {
            "Current file policy: read-only. File tools and sandboxed commands cannot modify files, and sandbox escalation is unavailable in this session.".into()
        }
        SandboxMode::WorkspaceWrite => format!(
            "Current file policy: workspace-write. File tools and sandboxed commands may modify files under the initial session workspace: {}, and in some platform temporary areas. This writable workspace root stays fixed at that initial directory even if the current working directory changes.",
            serde_json::to_string(&permissions.workspace_root.to_string_lossy()).unwrap_or_default()
        ),
        SandboxMode::DangerFullAccess => "Current file policy: danger-full-access. The file sandbox does not restrict file tools or commands.".into(),
    }
}

/// 审批段：每种审批方式一段，讲清要等谁、被拒后怎么办。「替我审批」的会话由审查者批准（crate::approval），这一段留空，
/// 由 guardian 插件的 `ftai:guardian` 段说明，免得模型同时看到「问用户」与「自动审批」两种说法。委派给子 agent 的
/// 「替我审批」审批策略是 never，同样由审查者批准，所以先按预设判，再看策略。
fn approval_context(permissions: &Permissions) -> &'static str {
    if permissions.preset == crate::approval::GUARDIAN_PRESET {
        return "";
    }
    match permissions.policy {
        ApprovalPolicy::Never => {
            "Approval is turned off in this session: actions that need approval are rejected without asking anyone, so do not request sandbox escalation (do not set `sandbox_permissions`)."
        }
        ApprovalPolicy::Ask => {
            "Approval in this session comes from the user: an action that needs approval, such as a sandbox escalation, waits until the user allows or rejects it in the app. If the user rejects it, do not retry it or work around it; continue without it or explain to the user what is blocked. If the user cannot be asked at the moment, the action is not run and the tool result says so."
        }
    }
}

/// 注册两个运行环境段（Agent 核心插件启动时）。取值时按会话 id 读会话头（可写根），不持有 Engine。
pub(crate) fn register(
    registry: &Arc<ToolRegistry>,
    ctx: &Context,
    engine: Weak<Engine>,
) -> anyhow::Result<()> {
    let session_engine = engine.clone();
    let permissions = move |input: &Assemble<'_>| {
        let engine = session_engine.upgrade()?;
        let header = engine.session(input.session_id).ok()??.header();
        Some(Permissions::of(
            header.cwd.as_deref(),
            engine.default_cwd(),
            input.events,
        ))
    };
    let permissions = Arc::new(permissions);
    let of = permissions.clone();
    let sandboxed = (permissions.clone(), engine.clone());
    registry.context(
        ctx,
        None,
        PromptContext {
            name: "sandbox:policy".into(),
            order: SANDBOX_POLICY_ORDER,
            text: Arc::new(move |input: &Assemble<'_>| {
                of(input)
                    .map(|permissions| policy_context(&permissions))
                    .unwrap_or_default()
            }),
        },
    )?;
    // 0.12 sandbox 插件的说明：紧跟文件策略段，按是否可提权与当前步是否可见网页工具裁剪
    registry.context(
        ctx,
        None,
        PromptContext {
            name: "ftai:sandbox".into(),
            order: SANDBOX_POLICY_ORDER + 1,
            text: Arc::new(move |input: &Assemble<'_>| {
                let (of, engine) = &sandboxed;
                // 当前步可见任一专用联网工具（网页或数据源实时查询）时，提醒不要用 curl/脚本提权绕过
                let has_online_tools =
                    input.tools.iter().chain(input.deferred.iter()).any(|tool| {
                        matches!(
                            tool.schema.name.as_str(),
                            "web_fetch" | "web_search" | "browser_open" | "data_query"
                        )
                    });
                match (of(input), engine.upgrade()) {
                    (Some(permissions), Some(engine)) => crate::sandbox::context_for(
                        &permissions.sandbox(),
                        &engine.sandbox_homes,
                        permissions.escalation_available(),
                        has_online_tools,
                    ),
                    _ => String::new(),
                }
            }),
        },
    )?;
    registry.context(
        ctx,
        None,
        PromptContext {
            name: "approval:policy".into(),
            order: APPROVAL_POLICY_ORDER,
            text: Arc::new(move |input: &Assemble<'_>| {
                permissions(input)
                    .map(|permissions| approval_context(&permissions).to_owned())
                    .unwrap_or_default()
            }),
        },
    )
}

/// 对齐的结果：要记下的事件，以及审批策略变了时给模型的消息。
#[derive(Debug, Default)]
pub struct Alignment {
    pub events: Vec<Event>,
    pub notice: Option<Value>,
}

/// 发送前把会话的权限对齐到界面选的预设：先补齐，再切换。认不出的预设名拒绝（同 `/permission` 报 unknown preset）。
/// `plugin` 是发起切换的插件（界面发起时没有）：记在切换写下的 `permission/preset` 上，补齐写的不算它的。预设的两个开关不一致时
/// `permission/preset` 一定在切换里写，不用在开关上再记一次。
pub fn align(events: &[Event], preset: &str, plugin: Option<&str>) -> anyhow::Result<Alignment> {
    let (sandbox, approval) = known(preset)?;
    let mut knobs = Knobs::fold(events);
    let mut written = Vec::new();
    fn record(written: &mut Vec<Event>, knobs: &mut Knobs, kind: &str, key: &str, value: &str) {
        written.push(Event::new(kind, json!({ key: value })));
        let slot = match kind {
            "permission/preset" => &mut knobs.preset,
            "sandbox/mode" => &mut knobs.sandbox,
            _ => &mut knobs.approval,
        };
        *slot = Some(value.to_owned());
    }
    // 补齐（0.12 的 pinInitialPermission，缺开关时按记下的预设补，见模块说明）
    if knobs.preset.is_none()
        && knobs.sandbox.is_none()
        && knobs.approval.is_none()
        && !knobs.seeded
    {
        let (mode, policy) = spec(DEFAULT_PRESET).expect("the default preset is in the table");
        record(
            &mut written,
            &mut knobs,
            "permission/preset",
            "preset",
            DEFAULT_PRESET,
        );
        record(&mut written, &mut knobs, "sandbox/mode", "mode", mode);
        record(
            &mut written,
            &mut knobs,
            "approval/policy",
            "policy",
            policy,
        );
    } else {
        let (fill_mode, fill_policy) = match &knobs.preset {
            Some(name) => spec(name).unwrap_or(("read-only", "ask")),
            None => (DEFAULT_MODE, DEFAULT_POLICY),
        };
        if knobs.preset.is_none() {
            let derived = knobs.derive().to_owned();
            if derived != CUSTOM {
                record(
                    &mut written,
                    &mut knobs,
                    "permission/preset",
                    "preset",
                    &derived,
                );
            }
        }
        if knobs.sandbox.is_none() {
            record(&mut written, &mut knobs, "sandbox/mode", "mode", fill_mode);
        }
        if knobs.approval.is_none() {
            record(
                &mut written,
                &mut knobs,
                "approval/policy",
                "policy",
                fill_policy,
            );
        }
    }
    // 切换（0.12 的 apply）
    let previous_policy = knobs.effective().1.to_owned();
    if knobs.derive() != preset {
        record(
            &mut written,
            &mut knobs,
            "permission/preset",
            "preset",
            preset,
        );
        if let (Some(plugin), Some(event)) = (plugin, written.last_mut()) {
            event.data["plugin"] = plugin.into();
        }
    }
    if knobs.effective().0 != sandbox {
        record(&mut written, &mut knobs, "sandbox/mode", "mode", sandbox);
    }
    let mut notice = None;
    if previous_policy != approval {
        record(
            &mut written,
            &mut knobs,
            "approval/policy",
            "policy",
            approval,
        );
        notice = Some(notice_of(&knobs, plugin.is_some()));
    }
    Ok(Alignment {
        events: written,
        notice,
    })
}

/// 提供 `permissionPresets`，不持有引擎。
pub(crate) struct Service(pub(crate) Weak<Engine>);

fn option_of(name: &str) -> anyhow::Result<PresetOption> {
    if name == CUSTOM {
        return Ok(PresetOption {
            value: CUSTOM.to_owned(),
            name: CUSTOM.to_owned(),
            sandbox: None,
            approval: None,
        });
    }
    let spec = preset_spec(name)?;
    Ok(PresetOption {
        value: name.to_owned(),
        name: name.to_owned(),
        sandbox: Some(spec.sandbox),
        approval: Some(spec.approval),
    })
}

/// 预设名认不认得；认不出时报 `permission/unknown-preset`（同 `permissionPresets.set`）。
pub fn check_preset(name: &str) -> anyhow::Result<()> {
    preset_spec(name).map(drop)
}

/// 预设表里的名字，按声明顺序。
pub fn preset_names() -> [&'static str; PRESETS.len()] {
    PRESETS.map(|(name, _, _)| name)
}

impl Engine {
    /// 外部入口给的预设（`ftai app --preset`，见 ftai_plugin_host 的 apps.rs）：切换会话的预设，记作用户的，同界面发送前对齐。
    /// 认不出的预设报 `permission/unknown-preset`、什么都不碰；子 agent 的会话报 `agent/subagent-session`。
    pub fn set_preset_from_entry(&self, session_id: &str, preset: &str) -> anyhow::Result<()> {
        check_preset(preset)?;
        let session = crate::driving::existing(self, session_id)?;
        crate::driving::ensure_settable(&session)?;
        self.set_permission_preset(&session, preset)
    }
}

fn preset_spec(name: &str) -> anyhow::Result<PresetSpec> {
    let (sandbox, approval) = known(name)
        .map_err(|error| ApiError::new("permission/unknown-preset", error.to_string()))?;
    Ok(PresetSpec {
        sandbox: SandboxMode::parse(sandbox).into(),
        approval: policy_of(approval),
    })
}

impl ftai_ext::PermissionPresetsApi for Service {
    fn names(&self, _caller: &ftai_ext::Caller) -> BoxFuture<'static, anyhow::Result<Vec<String>>> {
        Box::pin(async { Ok(PRESETS.map(|(name, _, _)| name.to_owned()).into()) })
    }

    fn catalog(
        &self,
        _caller: &ftai_ext::Caller,
    ) -> BoxFuture<'static, anyhow::Result<PermissionCatalog>> {
        Box::pin(async {
            let options = PRESETS
                .iter()
                .map(|(name, _, _)| option_of(name))
                .collect::<anyhow::Result<Vec<_>>>()?;
            Ok(PermissionCatalog {
                default_options: options.clone(),
                options,
                default_preset: DEFAULT_PRESET.to_owned(),
            })
        })
    }

    fn default_preset(
        &self,
        _caller: &ftai_ext::Caller,
    ) -> BoxFuture<'static, anyhow::Result<String>> {
        Box::pin(async { Ok(DEFAULT_PRESET.to_owned()) })
    }

    fn current(
        &self,
        _caller: &ftai_ext::Caller,
        session_id: String,
    ) -> BoxFuture<'static, anyhow::Result<String>> {
        let engine = self.0.upgrade();
        Box::pin(async move {
            let engine = engine.ok_or_else(|| anyhow::anyhow!("the agent core is gone"))?;
            let session = crate::driving::existing(&engine, &session_id)?;
            let knobs = Knobs::fold(&session.state.lock().unwrap().events);
            Ok(knobs.derive().to_owned())
        })
    }

    fn resolve(
        &self,
        _caller: &ftai_ext::Caller,
        name: String,
    ) -> BoxFuture<'static, anyhow::Result<PresetSpec>> {
        Box::pin(async move { preset_spec(&name) })
    }

    fn option_of(
        &self,
        _caller: &ftai_ext::Caller,
        name: String,
    ) -> BoxFuture<'static, anyhow::Result<PresetOption>> {
        Box::pin(async move { option_of(&name) })
    }

    fn set(
        &self,
        caller: &ftai_ext::Caller,
        session_id: String,
        name: String,
    ) -> BoxFuture<'static, anyhow::Result<()>> {
        let engine = self.0.upgrade();
        let caller = caller.clone();
        let plugin = caller
            .plugin
            .clone()
            .unwrap_or_else(|| ftai_ext::AGENT_SCOPE_CALLER.to_owned());
        Box::pin(async move {
            let engine = engine.ok_or_else(|| anyhow::anyhow!("the agent core is gone"))?;
            // 取会话之前先查预设（认不出的预设什么都不碰），子 agent 给稳定的错误码；写入走界面同一条路径
            let spec = preset_spec(&name)?;
            let session = crate::driving::existing(&engine, &session_id)?;
            crate::driving::ensure_settable(&session)?;
            // 插件可以随时收紧、切到别的预设；放宽到完全访问要先声明 `permissions.full-access`，再由用户按插件授权
            // （docs/rust-host/plugin-capabilities.md）。会话本来就是完全访问时再设一次不算放宽，照常
            let current = SandboxMode::parse(
                Knobs::fold(&session.state.lock().unwrap().events)
                    .effective()
                    .0,
            );
            if spec.sandbox == ftai_ext::SandboxMode::DangerFullAccess
                && current != SandboxMode::DangerFullAccess
            {
                if !caller
                    .capabilities
                    .has(ftai_ext::Capability::PermissionsFullAccess)
                {
                    return Err(ApiError::new(
                        ftai_ext::CAPABILITY_NOT_DECLARED,
                        "switching to full access needs `permissions.full-access` in ftai.capabilities",
                    )
                    .into());
                }
                // 等用户答（最多 60 秒）：这期间不拿会话的锁
                let allowed = match engine.plugin_grants() {
                    Some(grants) => grants.full_access(&caller, &session_id).await,
                    None => false,
                };
                if !allowed {
                    tracing::info!(
                        plugin,
                        session = session_id,
                        "a plugin was refused full access: the user did not allow it"
                    );
                    return Err(ApiError::new(
                        "permission/full-access-not-allowed",
                        "the user did not allow this plugin to switch the conversation to full access",
                    )
                    .into());
                }
            }
            tracing::info!(
                plugin,
                session = session_id,
                preset = name,
                "a plugin set the permission preset"
            );
            engine.set_permission_preset_by(&session, &name, Some(&plugin))
        })
    }
}

impl From<SandboxMode> for ftai_ext::SandboxMode {
    fn from(mode: SandboxMode) -> ftai_ext::SandboxMode {
        match mode {
            SandboxMode::ReadOnly => ftai_ext::SandboxMode::ReadOnly,
            SandboxMode::WorkspaceWrite => ftai_ext::SandboxMode::WorkspaceWrite,
            SandboxMode::DangerFullAccess => ftai_ext::SandboxMode::DangerFullAccess,
        }
    }
}

impl From<ftai_ext::SandboxMode> for SandboxMode {
    fn from(mode: ftai_ext::SandboxMode) -> SandboxMode {
        match mode {
            ftai_ext::SandboxMode::ReadOnly => SandboxMode::ReadOnly,
            ftai_ext::SandboxMode::WorkspaceWrite => SandboxMode::WorkspaceWrite,
            ftai_ext::SandboxMode::DangerFullAccess => SandboxMode::DangerFullAccess,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn event(kind: &str, data: Value) -> Event {
        Event::new(kind, data)
    }

    fn written(alignment: &Alignment) -> Vec<(String, Value)> {
        alignment
            .events
            .iter()
            .map(|event| (event.kind.clone(), event.data.clone()))
            .collect()
    }

    fn pair(kind: &str, data: Value) -> (String, Value) {
        (kind.to_owned(), data)
    }

    #[test]
    fn a_fresh_session_pins_the_default_then_switches() {
        let aligned = align(&[], "read-only", None).unwrap();
        assert_eq!(
            written(&aligned),
            [
                pair("permission/preset", json!({ "preset": "workspace-write" })),
                pair("sandbox/mode", json!({ "mode": "workspace-write" })),
                pair("approval/policy", json!({ "policy": "ask" })),
                pair("permission/preset", json!({ "preset": "read-only" })),
                pair("sandbox/mode", json!({ "mode": "read-only" })),
            ]
        );
        assert!(aligned.notice.is_none());
        // 切到完全访问：审批策略从 ask 变成 never，给模型一条消息
        let aligned = align(&[], "danger-full-access", None).unwrap();
        let notice = aligned.notice.unwrap();
        assert_eq!(
            notice["content"][0]["text"],
            "The approval policy changed (by the user): approval is now turned off. Follow the current runtime context."
        );
        assert_eq!(notice["source"], json!({ "kind": "user-approval" }));
    }

    #[test]
    fn a_preset_without_its_knobs_is_filled_from_the_preset_not_widened() {
        // Rust 早先只写了预设：按预设补成 read-only，不按部署默认补成 workspace-write
        let events = [event("permission/preset", json!({ "preset": "read-only" }))];
        let aligned = align(&events, "read-only", None).unwrap();
        assert_eq!(
            written(&aligned),
            [
                pair("sandbox/mode", json!({ "mode": "read-only" })),
                pair("approval/policy", json!({ "policy": "ask" })),
            ]
        );
        // 认不出的预设（早先的对照工具写过 default）按最严的补
        let events = [event("permission/preset", json!({ "preset": "default" }))];
        let aligned = align(&events, "guardian", None).unwrap();
        assert_eq!(
            written(&aligned),
            [
                pair("sandbox/mode", json!({ "mode": "read-only" })),
                pair("approval/policy", json!({ "policy": "ask" })),
                pair("permission/preset", json!({ "preset": "guardian" })),
                pair("sandbox/mode", json!({ "mode": "workspace-write" })),
            ]
        );
    }

    #[test]
    fn switching_records_only_what_changed() {
        let events = [
            event("permission/preset", json!({ "preset": "workspace-write" })),
            event("sandbox/mode", json!({ "mode": "workspace-write" })),
            event("approval/policy", json!({ "policy": "ask" })),
        ];
        assert!(written(&align(&events, "workspace-write", None).unwrap()).is_empty());
        // guardian 与 workspace-write 开关相同，只记预设
        assert_eq!(
            written(&align(&events, "guardian", None).unwrap()),
            [pair("permission/preset", json!({ "preset": "guardian" }))]
        );
        assert!(align(&events, "default", None).is_err());
    }

    #[test]
    fn the_current_preset_follows_the_last_choice_while_its_knobs_match() {
        let knobs = |preset: Option<&str>, sandbox: Option<&str>, approval: Option<&str>| Knobs {
            preset: preset.map(str::to_owned),
            sandbox: sandbox.map(str::to_owned),
            approval: approval.map(str::to_owned),
            delegated_approval: false,
            seeded: false,
        };
        let guardian = knobs(Some("guardian"), Some("workspace-write"), Some("ask"));
        assert_eq!(guardian.derive(), "guardian");
        // 委派给子 agent 的「替我审批」：审批被委派改成 never 仍是 guardian；不是委派来的 never、沙箱不一致、其余预设都照常推
        let delegated = |preset, sandbox| Knobs {
            delegated_approval: true,
            ..knobs(Some(preset), Some(sandbox), Some("never"))
        };
        assert_eq!(
            delegated("guardian", "workspace-write").derive(),
            "guardian"
        );
        assert_eq!(delegated("guardian", "read-only").derive(), CUSTOM);
        assert_eq!(
            delegated("workspace-write", "workspace-write").derive(),
            CUSTOM
        );
        assert_eq!(
            knobs(Some("guardian"), Some("workspace-write"), Some("never")).derive(),
            CUSTOM
        );
        // 只看最后一次审批策略的来源
        let fold = |sources: &[Option<&str>]| {
            let events: Vec<Event> = sources
                .iter()
                .map(|source| {
                    let mut data = json!({ "policy": "never" });
                    if let Some(source) = source {
                        data["source"] = json!(source);
                    }
                    event("approval/policy", data)
                })
                .collect();
            Knobs::fold(&events).delegated_approval
        };
        assert!(fold(&[None, Some("delegation")]));
        assert!(!fold(&[Some("delegation"), None]));
        assert_eq!(
            knobs(Some("read-only"), Some("workspace-write"), Some("ask")).derive(),
            "workspace-write"
        );
        assert_eq!(
            knobs(None, Some("danger-full-access"), Some("ask")).derive(),
            CUSTOM
        );
        assert_eq!(knobs(None, None, None).derive(), "workspace-write");
    }

    #[test]
    fn effective_permissions_fall_back_to_defaults_and_fail_closed() {
        let default_cwd = Path::new("/host");
        // 没有记录：部署默认，可写根是会话建立时的目录（换目录不改它）
        let events = [event(
            "working-directory/change",
            json!({ "cwd": "/elsewhere" }),
        )];
        let permissions = Permissions::of(Some("/w"), default_cwd, &events);
        assert_eq!(permissions.preset, "workspace-write");
        assert_eq!(permissions.mode, SandboxMode::WorkspaceWrite);
        assert_eq!(permissions.policy, ApprovalPolicy::Ask);
        assert_eq!(permissions.workspace_root, Path::new("/w"));
        assert_eq!(
            policy_context(&permissions),
            "Current file policy: workspace-write. File tools and sandboxed commands may modify files under the initial session workspace: \"/w\", and in some platform temporary areas. This writable workspace root stays fixed at that initial directory even if the current working directory changes."
        );
        assert!(permissions.escalation_available());
        assert!(
            approval_context(&permissions)
                .starts_with("Approval in this session comes from the user:")
        );
        assert_eq!(
            Permissions::of(None, default_cwd, &[]).workspace_root,
            default_cwd
        );
        // 完全访问：审批 never
        let events = [
            event(
                "permission/preset",
                json!({ "preset": "danger-full-access" }),
            ),
            event("sandbox/mode", json!({ "mode": "danger-full-access" })),
            event("approval/policy", json!({ "policy": "never" })),
        ];
        let permissions = Permissions::of(Some("/w"), default_cwd, &events);
        assert_eq!(permissions.preset, "danger-full-access");
        assert_eq!(permissions.policy, ApprovalPolicy::Never);
        assert!(approval_context(&permissions).starts_with("Approval is turned off"));
        // 「替我审批」：审批由审查者给，核心这一段留空，交给 guardian 插件的段
        let events = [
            event("permission/preset", json!({ "preset": "guardian" })),
            event("sandbox/mode", json!({ "mode": "workspace-write" })),
            event("approval/policy", json!({ "policy": "ask" })),
        ];
        let permissions = Permissions::of(Some("/w"), default_cwd, &events);
        assert_eq!(permissions.policy, ApprovalPolicy::Ask);
        assert_eq!(approval_context(&permissions), "");
        // 认不出的模式与策略：只读、ask，预设是 custom
        let events = [
            event("sandbox/mode", json!({ "mode": "everything" })),
            event("approval/policy", json!({ "policy": "sometimes" })),
        ];
        let permissions = Permissions::of(Some("/w"), default_cwd, &events);
        assert_eq!(permissions.preset, CUSTOM);
        assert_eq!(permissions.mode, SandboxMode::ReadOnly);
        assert_eq!(permissions.policy, ApprovalPolicy::Ask);
        assert!(permissions.escalation_available());
        assert!(policy_context(&permissions).contains("try the tool normally"));

        // 只读 + approval/policy=never（例如只读子 agent）：抑制重试提示并声明不可提权
        let events = [
            event("sandbox/mode", json!({ "mode": "read-only" })),
            event("approval/policy", json!({ "policy": "never" })),
        ];
        let never_ro = Permissions::of(Some("/w"), default_cwd, &events);
        assert!(!never_ro.escalation_available());
        assert_eq!(
            policy_context(&never_ro),
            "Current file policy: read-only. File tools and sandboxed commands cannot modify files, and sandbox escalation is unavailable in this session."
        );

        // 委派给子 agent 的 guardian：策略为 never 但仍由审查者审批，可提权
        let events = [
            event("permission/preset", json!({ "preset": "guardian" })),
            event("sandbox/mode", json!({ "mode": "workspace-write" })),
            event(
                "approval/policy",
                json!({ "policy": "never", "source": "delegation" }),
            ),
        ];
        let guardian_sub = Permissions::of(Some("/w"), default_cwd, &events);
        assert_eq!(guardian_sub.preset, "guardian");
        assert!(guardian_sub.escalation_available());
    }
}
