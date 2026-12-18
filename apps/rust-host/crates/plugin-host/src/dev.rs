//! 开发中的插件（docs/plugins/develop.md）：模型经开发工具把正在写的插件装进当前的 FtAi 调试。
//!
//! - 开发插件装在数据目录的 `plugins-dev/`：布局、门禁与再核对同用户的插件目录（[`crate::packages`]），另允许本地包文件
//!   （同 profile，[`Packages::profile`]），与一方插件同名的不装、不加载。用户的插件目录里从不出现本地包文件，市场安装的门禁
//!   不受影响。
//! - 开发插件排在清单最后交给桌面端的插件进程（[`DevPlugins::extend`]）。与已装插件同名的开发插件不加载（[`NAME_TAKEN`]），
//!   安装时就拒绝。开发插件没有开关，不要了就卸载。
//! - 隔离：带着开发插件的一代插件进程激活失败或崩溃时，下一代不再带它们（[`DevPlugins::quarantine_loaded`]，记在目录的
//!   `quarantine.json`，重启后仍算）。插件进程按顺序激活、激活失败按退避一直重试，一个 `apply` 挂住或让进程退出的插件会让
//!   全部 TS 插件反复起不来；隔离把影响限制在开发插件自己。重新安装开发插件时解除。
//! - 按对话允许（[`Consent`]）：对话第一次装、卸开发插件之前，或模型用 [`AUTHORIZE`] 提前申请时，请用户本人确认。用宿主
//!   「需要用户本人确认」的审批（`explicit_user_consent`）：卡在对话里，手机远程控制也能答，一直等到答复，这一轮停止时撤回；
//!   替我审批的审查者、插件代答与完全访问都替不了，子 agent 与没有界面时不放行。允许之后这个对话再装、卸都不问。只记在内存里，
//!   宿主重启后再问。用户拒绝后，这个对话里安装、卸载都不再弹卡、直接失败；只有模型用 [`AUTHORIZE`] 申请（用户开口要装时）
//!   能再问，且不在拒绝的那一轮。同一对话同时来的申请排队，只弹一张。
//! - 工具（按需加载，组 [`GROUP`]）：申请、安装、查看与卸载。它们不走会话的审批：确认由上面的按对话允许把关，允许过的对话
//!   不再弹卡（替我审批下也不交审查者）。

use std::collections::{HashMap, HashSet, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, Weak};
use std::time::Duration;

use ftai_agent::approval::ApprovalRequest;
use ftai_agent::engine::Engine;
use ftai_agent::registry::{Tool, ToolExecutor, ToolGroup, ToolRegistry, ToolResult};
use ftai_atomic_write::{WriteOptions, write_file_atomic};
use ftai_ext::{ApprovalOutcome, ToolExecution, ToolSchema};
use ftai_framework::Context;
use futures::FutureExt;
use futures::future::BoxFuture;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::packages::{Managed, Packages, PackagesConfig, install_error, reserved_name_error};
use crate::{LoadFailure, TsPlugin, TsPlugins};

/// 开发插件目录在数据目录下的名字。
const DIR: &str = "plugins-dev";
/// 隔离的记录，在开发插件目录里。
const QUARANTINE_FILE: &str = "quarantine.json";
/// 隔离原因最多留这么长（取末尾：插件进程退出时的 stderr 尾部在最后）。
const MAX_REASON: usize = 4000;
/// 与已装插件同名，没有加载。
pub(crate) const NAME_TAKEN: &str = "dev_name_taken";
/// 被隔离，没有加载。
pub(crate) const QUARANTINED: &str = "dev_quarantined";
/// 装上之后新进程没起来时，等隔离之后的下一代起来最多这么久（退避在 30 秒以内，激活本身最多 60 秒）。
const RECOVER_WAIT: Duration = Duration::from_secs(100);
/// 查看状态时带上的插件进程日志行数。
const STATUS_LOG_LINES: usize = 40;

const GROUP: &str = "plugin-dev";
const GROUP_PURPOSE: &str = "Install, inspect, and uninstall FtAi plugins under development";
const GROUP_INSTRUCTIONS: &str = "When the task will install a plugin into this app, call plugin_dev_authorize first, before writing any code, so the user can confirm while still present. Build and pack the plugin (`pnpm build`, then `pnpm pack`) and install the .tgz. Reinstall after every change. After installing, load the plugin's own tools with tool_search to test them; ask the user to check its UI.";

const AUTHORIZE: &str = "plugin_dev_authorize";
const INSTALL: &str = "plugin_dev_install";
const STATUS: &str = "plugin_dev_status";
const UNINSTALL: &str = "plugin_dev_uninstall";

const AUTHORIZE_DESCRIPTION: &str = "Ask the user to allow this conversation to install and uninstall plugins under development in this FtAi app. Waits for the answer; returns at once if already allowed. Installing or uninstalling asks the same question if the user has not answered it yet. After the user declines, only this tool can ask again: call it only when the user asks you to install.";
const INSTALL_DESCRIPTION: &str = "Install or update a FtAi plugin under development from its package tarball (.tgz made by `pnpm pack`) into this FtAi app, then report whether it loaded. This restarts the plugin process.";
const STATUS_DESCRIPTION: &str = "Show plugins under development: each plugin's version and load status or failure, and recent plugin-process log lines (shared by all plugins).";
const UNINSTALL_DESCRIPTION: &str =
    "Uninstall a plugin under development and delete its data. Use when the user is done with it.";

const AUTHORIZE_PARAMETERS: &str = r#"{"type":"object","properties":{}}"#;
const INSTALL_PARAMETERS: &str = r#"{"type":"object","properties":{"tarball":{"type":"string","description":"Path to the .tgz file, absolute or relative to the working directory."}},"required":["tarball"]}"#;
const STATUS_PARAMETERS: &str = r#"{"type":"object","properties":{"name":{"type":"string","description":"Package name of one plugin; omit to show all."}}}"#;
const UNINSTALL_PARAMETERS: &str = r#"{"type":"object","properties":{"name":{"type":"string","description":"Package name of the plugin under development."}},"required":["name"]}"#;

/// 错误名：工具失败记在 tool/result 上，不进模型看到的内容。
const ERROR_NAME: &str = "PluginDevError";

#[derive(Serialize, Deserialize)]
struct Quarantine {
    reason: String,
}

/// 开发插件目录与按对话的允许。
pub(crate) struct DevPlugins {
    pub(crate) packages: Packages,
    consent: Consent,
    /// 上次组合清单时列出的开发插件（交给插件进程的与没加载的）：插件页据此标出，卸载据此找目录。
    listed: Mutex<HashSet<String>>,
    /// 上次组合清单时交给插件进程的开发插件：这一代失败时隔离它们。
    loaded: Mutex<HashSet<String>>,
}

impl DevPlugins {
    /// `config` 是用户插件目录的配置，换成数据目录下的 [`DIR`]；`reserved` 是一方插件的名字。
    pub(crate) fn new(
        data_home: &Path,
        node: &str,
        config: &PackagesConfig,
        reserved: HashSet<String>,
    ) -> anyhow::Result<DevPlugins> {
        // 跟着用户插件目录的下载源：开发插件依赖的包照常从源上装
        let registry = crate::registry::effective(config.registry.as_deref(), &config.dir);
        let config = PackagesConfig {
            dir: data_home.join(DIR),
            profile_home: None,
            ..config.clone()
        };
        Ok(DevPlugins {
            packages: Packages::profile(node, &config, reserved, &registry)?,
            consent: Consent::default(),
            listed: Mutex::default(),
            loaded: Mutex::default(),
        })
    }

    /// 这个名字是上次列出的开发插件。
    pub(crate) fn owns(&self, name: &str) -> bool {
        self.listed.lock().unwrap().contains(name)
    }

    pub(crate) fn listed(&self) -> HashSet<String> {
        self.listed.lock().unwrap().clone()
    }

    /// 目录里装着的开发插件。
    pub(crate) async fn installed(&self) -> Vec<String> {
        self.packages
            .installer
            .installed_versions()
            .await
            .map(|installed| installed.into_iter().map(|(name, _)| name).collect())
            .unwrap_or_default()
    }

    /// 把开发插件接到清单后面（见模块说明）：`plugins`、`skipped` 是用户插件目录的（含随应用分发的）。
    pub(crate) async fn extend(&self, plugins: &mut Vec<TsPlugin>, skipped: &mut Vec<LoadFailure>) {
        let mut listed = HashSet::new();
        let mut loaded = HashSet::new();
        let (developing, rejected) = self.packages.current(&HashSet::new()).await;
        let taken: HashSet<String> = plugins
            .iter()
            .map(|plugin| plugin.name.clone())
            .chain(skipped.iter().map(|failure| failure.name.clone()))
            .collect();
        let quarantine = self.quarantined();
        for failure in rejected {
            listed.insert(failure.name.clone());
            skipped.push(failure);
        }
        for plugin in developing {
            listed.insert(plugin.name.clone());
            if taken.contains(&plugin.name) {
                skipped.push(failure(
                    &plugin.name,
                    NAME_TAKEN,
                    format!("{} is already installed as a regular plugin", plugin.name),
                ));
            } else if let Some(reason) = &quarantine {
                skipped.push(failure(&plugin.name, QUARANTINED, reason.clone()));
            } else {
                loaded.insert(plugin.name.clone());
                plugins.push(plugin);
            }
        }
        *self.listed.lock().unwrap() = listed;
        *self.loaded.lock().unwrap() = loaded;
    }

    /// 带着开发插件的一代插件进程失败了：隔离它们并交回名字，调用方把它们从清单里拿掉；这一代没带开发插件时为 None。
    pub(crate) fn quarantine_loaded(&self, reason: &str) -> Option<(HashSet<String>, String)> {
        let loaded = std::mem::take(&mut *self.loaded.lock().unwrap());
        if loaded.is_empty() {
            return None;
        }
        let reason = tail(reason, MAX_REASON);
        let record = Quarantine {
            reason: reason.clone(),
        };
        // 写不进去也照样在这一次拿掉：只是重启后不再算
        let written = serde_json::to_vec_pretty(&record)
            .map_err(anyhow::Error::from)
            .and_then(|bytes| {
                write_file_atomic(
                    &self.packages.dir().join(QUARANTINE_FILE),
                    &bytes,
                    WriteOptions {
                        mode: 0o644,
                        dir_mode: None,
                    },
                )
                .map_err(anyhow::Error::from)
            });
        if let Err(error) = written {
            tracing::warn!("cannot record the quarantine of plugins under development: {error:#}");
        }
        Some((loaded, reason))
    }

    /// 隔离着时的原因。
    fn quarantined(&self) -> Option<String> {
        let bytes = std::fs::read(self.packages.dir().join(QUARANTINE_FILE)).ok()?;
        // 读不懂也算隔离着：失败时收紧
        Some(
            serde_json::from_slice::<Quarantine>(&bytes)
                .map(|record| record.reason)
                .unwrap_or_else(|_| "quarantined".into()),
        )
    }

    /// 解除隔离（重新安装了开发插件）。
    fn release(&self) {
        let file = self.packages.dir().join(QUARANTINE_FILE);
        if let Err(error) = std::fs::remove_file(&file)
            && error.kind() != std::io::ErrorKind::NotFound
        {
            tracing::warn!("cannot lift the quarantine of plugins under development: {error}");
        }
    }
}

/// 按对话的允许（见模块说明），只在内存里。
#[derive(Default)]
struct Consent {
    /// 允许过的对话。
    allowed: Mutex<HashSet<String>>,
    /// 用户拒绝过的对话 → 拒绝时的轮次。
    declined: Mutex<HashMap<String, Option<u64>>>,
    /// 每个对话一把锁：同时来的申请排队，前一个答完，后面的直接用结论，不再弹卡。
    asking: Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>,
}

/// 这次要做的事，写在确认卡上。
enum Action<'a> {
    /// 模型提前申请，还没有具体的插件。
    Ahead,
    Install {
        name: &'a str,
        version: &'a str,
    },
    Uninstall {
        name: &'a str,
    },
}

impl Action<'_> {
    /// 给审批记录的原因与卡上的说明。
    fn texts(&self) -> (String, Value) {
        let (reason, en, zh) = match self {
            Action::Ahead => (String::new(), String::new(), String::new()),
            Action::Install { name, version } => (
                format!(" (now: install {name} {version})"),
                format!(" This time: install {name} {version}."),
                format!("这次要安装 {name} {version}。"),
            ),
            Action::Uninstall { name } => (
                format!(" (now: uninstall {name})"),
                format!(" This time: uninstall {name}."),
                format!("这次要卸载 {name}。"),
            ),
        };
        (
            format!(
                "The model asks to install and uninstall plugins under development in this conversation{reason}"
            ),
            json!({
                "en": format!(
                    "Allow this conversation to install and uninstall plugins under development?{en} Plugins have the same permissions as FtAi. Once allowed, this conversation will not ask again."
                ),
                "zh": format!(
                    "允许这个对话安装、卸载开发中的插件？{zh}插件与 FtAi 拥有相同的权限，允许后本对话不再询问。"
                ),
            }),
        )
    }
}

const DECLINED: &str = "The user chose Decline on the confirmation card, so this conversation may not install or uninstall plugins under development, and nothing was done. This was the user's own choice, not a setting or approval policy. Do not retry, work around it, or ask again; only if the user later asks you to install, call plugin_dev_authorize.";
/// 本对话拒绝过之后再装、卸：不弹卡。
const DECLINED_EARLIER: &str = "The user declined on the confirmation card earlier in this conversation, so plugins under development may not be installed or uninstalled here, and nothing was done. If the user has since asked you to install, call plugin_dev_authorize to ask again; otherwise do not.";
const CANNOT_ASK: &str = "Installing or uninstalling plugins under development needs the user's own confirmation, which cannot be requested from this session (for example in a subagent), so nothing was done. Leave it to the user's main conversation.";
const NO_ONE: &str = "Installing or uninstalling plugins under development needs the user's own confirmation, but no FtAi window or remote-control device is connected to ask, so nothing was done.";

/// 拒绝过之后这次还弹不弹卡（返回 true 即不弹、直接失败）：安装、卸载一律不弹；模型提前申请（`asking_again`，用户开口要装
/// 时）可以再问，但不在拒绝的那一轮。轮次认不出时按不弹（失败时收紧）。
fn refused(declined_at: Option<Option<u64>>, turn: Option<u64>, asking_again: bool) -> bool {
    match declined_at {
        None => false,
        Some(_) if !asking_again => true,
        Some(at) => at.is_none() || turn.is_none() || at == turn,
    }
}

/// 对话进行中的轮次（最后一个 `turn/start`）。只在要判拒绝时读：要遍历整个日志。
fn current_turn(engine: &Engine, session: &str) -> Option<u64> {
    engine
        .live(session)?
        .events_json()
        .iter()
        .rev()
        .find(|event| event["type"] == "turn/start")
        .and_then(|event| event["data"]["turn"].as_u64())
}

/// 这个对话能不能做 `action`：允许过直接放行，否则请用户本人确认（见模块说明）。不放行时交回给模型的失败。
async fn authorize(
    dev: &DevPlugins,
    engine: &Engine,
    exec: &ToolExecution,
    action: Action<'_>,
) -> Result<(), ToolResult> {
    let session = &exec.agent.id;
    let consent = &dev.consent;
    let lock = consent
        .asking
        .lock()
        .unwrap()
        .entry(session.clone())
        .or_default()
        .clone();
    // 等用户答的时候不持别的锁：卡可能一直等着
    let _asking = lock.lock().await;
    if consent.allowed.lock().unwrap().contains(session) {
        return Ok(());
    }
    let declined_at = consent.declined.lock().unwrap().get(session).copied();
    let asking_again = matches!(action, Action::Ahead);
    // 只有拒绝过、又是再申请时才要比轮次（读轮次要遍历整个日志）
    let turn = if declined_at.is_some() && asking_again {
        current_turn(engine, session)
    } else {
        None
    };
    if refused(declined_at, turn, asking_again) {
        let message = if asking_again {
            DECLINED
        } else {
            DECLINED_EARLIER
        };
        return Err(failed(message, "CONSENT_DECLINED"));
    }
    let (reason, display) = action.texts();
    let decision = engine
        .request_approval(ApprovalRequest {
            session_id: session.clone(),
            tool_name: exec.name.clone(),
            call_id: Some(exec.call_id.clone()),
            // 要做的事已经写在说明里，参数（包文件路径）不再另列
            reason: Some(reason),
            display_reason: Some(display),
            explicit_user_consent: true,
            ..ApprovalRequest::default()
        })
        .await;
    let decision = match decision {
        Ok(decision) => decision,
        Err(error) => {
            tracing::warn!("cannot ask to allow plugin development: {error:#}");
            return Err(failed(NO_ONE, "CONSENT_UNAVAILABLE"));
        }
    };
    match decision.outcome {
        ApprovalOutcome::AllowedOnce => {
            consent.declined.lock().unwrap().remove(session);
            consent.allowed.lock().unwrap().insert(session.clone());
            Ok(())
        }
        ApprovalOutcome::Rejected if decision.by_user => {
            let turn = current_turn(engine, session);
            consent
                .declined
                .lock()
                .unwrap()
                .insert(session.clone(), turn);
            Err(failed(DECLINED, "CONSENT_DECLINED"))
        }
        // 子 agent，或不能交互的审批策略
        ApprovalOutcome::Rejected => Err(failed(CANNOT_ASK, "CONSENT_UNAVAILABLE")),
        ApprovalOutcome::Unavailable => Err(failed(NO_ONE, "CONSENT_UNAVAILABLE")),
        // 这一轮停止时卡随之撤回；工具执行多半也已被丢掉
        ApprovalOutcome::Cancelled => Err(failed(
            "The confirmation was cancelled, so nothing was done.",
            "CONSENT_CANCELLED",
        )),
    }
}

pub(crate) fn failure(name: &str, code: &str, message: String) -> LoadFailure {
    LoadFailure {
        name: name.to_owned(),
        code: code.to_owned(),
        message,
        service: None,
        replacement: None,
        rows: None,
    }
}

/// 字符串的末尾 `max` 个字节以内（按字符边界）。
fn tail(text: &str, max: usize) -> String {
    if text.len() <= max {
        return text.to_owned();
    }
    let mut start = text.len() - max;
    while !text.is_char_boundary(start) {
        start += 1;
    }
    format!("…{}", &text[start..])
}

/// 工具参数里的路径：相对路径按会话的工作目录解析。
fn resolve(raw: &str, cwd: &Path) -> PathBuf {
    let path = Path::new(raw);
    if path.is_absolute() {
        path.to_owned()
    } else {
        cwd.join(path)
    }
}

/// 四个工具共用的执行者。
struct DevTool {
    kind: Kind,
    dev: Weak<DevPlugins>,
    managed: Weak<Managed>,
    engine: Weak<Engine>,
}

#[derive(Clone, Copy)]
enum Kind {
    Authorize,
    Install,
    Status,
    Uninstall,
}

impl ToolExecutor for DevTool {
    fn execute(&self, exec: ToolExecution, cwd: PathBuf) -> BoxFuture<'static, ToolResult> {
        let (Some(dev), Some(managed), Some(engine)) = (
            self.dev.upgrade(),
            self.managed.upgrade(),
            self.engine.upgrade(),
        ) else {
            return async { ToolResult::error("plugin development is unavailable") }.boxed();
        };
        let kind = self.kind;
        async move {
            let args = ftai_agent::args::parse(&exec.arguments);
            match kind {
                Kind::Authorize => match authorize(&dev, &engine, &exec, Action::Ahead).await {
                    Ok(()) => ToolResult::ok(
                        "This conversation may install and uninstall plugins under development.",
                    ),
                    Err(failure) => failure,
                },
                Kind::Install => install(&dev, &managed, &engine, &exec, &args, &cwd).await,
                Kind::Status => status(&dev, &managed, &args).await,
                Kind::Uninstall => uninstall(&dev, &managed, &engine, &exec, &args).await,
            }
        }
        .boxed()
    }
}

fn text_arg<'a>(args: &'a Value, key: &str) -> Option<&'a str> {
    args.get(key)
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
}

fn failed(message: &str, code: &str) -> ToolResult {
    ToolResult::failed(message, ERROR_NAME, code)
}

async fn install(
    dev: &DevPlugins,
    managed: &Managed,
    engine: &Engine,
    exec: &ToolExecution,
    args: &Value,
    cwd: &Path,
) -> ToolResult {
    let Some(raw) = text_arg(args, "tarball") else {
        return failed("tarball is required", "INVALID_ARGUMENTS");
    };
    let path = resolve(raw, cwd);
    if !path.is_file() {
        return failed(
            &format!("no file at {}", path.display()),
            "TARBALL_NOT_FOUND",
        );
    }
    let manifest = {
        let path = path.clone();
        tokio::task::spawn_blocking(move || ftai_plugin_packages::tarball_manifest(&path)).await
    };
    let manifest = match manifest {
        Ok(Ok(manifest)) => manifest,
        Ok(Err(error)) => {
            return failed(
                &format!("cannot read the package: {error:#}"),
                "INVALID_PACKAGE",
            );
        }
        Err(error) => return failed(&error.to_string(), "INVALID_PACKAGE"),
    };
    let Some(name) = manifest.get("name").and_then(Value::as_str) else {
        return failed("the package has no name", "INVALID_PACKAGE");
    };
    let version = manifest
        .get("version")
        .and_then(Value::as_str)
        .unwrap_or_default();
    // 装不了的先说，不为它弹确认卡
    if managed.packages.is_bundled_name(name) {
        let error = reserved_name_error(name);
        return failed(&error.message, &error.code);
    }
    if managed.installed_regularly(name).await {
        return failed(
            &format!(
                "{name} is already installed as a regular plugin. Ask the user to uninstall it on the Plugins page first, or rename the package."
            ),
            NAME_TAKEN,
        );
    }
    if let Err(failure) = authorize(dev, engine, exec, Action::Install { name, version }).await {
        return failure;
    }
    let service = &managed.service;
    let _busy = managed.packages.busy.lock().await;
    // 升级时 pnpm 要替换已装插件的文件；换完插件进程之后才放下，界面一半最后换（同插件页的安装）
    let _held = service.hold_client();
    if let Err(error) = dev.packages.installer.install_tarball(&path).await {
        let error = install_error(error);
        return failed(&error.message, &error.code);
    }
    dev.release();
    let before = service.generation();
    if let Err(error) = service.reload().await {
        // 新进程没起来，多半是这个插件让它激活不了：等隔离之后的下一代起来，再照实回报（隔离原因在失败里）
        tracing::warn!(
            plugin = name,
            "plugin process did not restart after installing a plugin under development: {error:#}"
        );
        let _ = tokio::time::timeout(RECOVER_WAIT, service.activated(before + 2)).await;
    }
    ToolResult::ok(report(service, name).to_string())
}

/// 一个开发插件的状态：版本、两半、声明的能力与加载失败。
fn report(service: &TsPlugins, name: &str) -> Value {
    let plugin = service
        .plugins()
        .into_iter()
        .find(|plugin| plugin.name == name);
    let failure = service
        .failures()
        .into_iter()
        .find(|failure| failure.name == name);
    let mut item = json!({ "name": name, "loaded": plugin.is_some() && failure.is_none() });
    if let Some(plugin) = &plugin {
        item["version"] = json!(plugin.version);
        item["hostHalf"] = json!(plugin.entry.is_some());
        item["uiHalf"] = json!(plugin.ui.client.is_some());
        if let Some(capabilities) = &plugin.capabilities {
            item["capabilities"] = json!(capabilities);
        }
    }
    if let Some(failure) = failure {
        item["failure"] = json!({ "code": failure.code, "message": failure.message });
    }
    item
}

async fn status(dev: &DevPlugins, managed: &Managed, args: &Value) -> ToolResult {
    let wanted = text_arg(args, "name");
    let service = &managed.service;
    let mut names: Vec<String> = dev.listed().into_iter().collect();
    names.sort();
    let plugins: Vec<Value> = names
        .iter()
        .filter(|name| wanted.is_none_or(|wanted| wanted == name.as_str()))
        .map(|name| report(service, name))
        .collect();
    let result = json!({
        "plugins": plugins,
        "recentLog": service.recent_log(STATUS_LOG_LINES),
    });
    ToolResult::ok(result.to_string())
}

async fn uninstall(
    dev: &DevPlugins,
    managed: &Managed,
    engine: &Engine,
    exec: &ToolExecution,
    args: &Value,
) -> ToolResult {
    let Some(name) = text_arg(args, "name") else {
        return failed("name is required", "INVALID_ARGUMENTS");
    };
    if !dev
        .installed()
        .await
        .iter()
        .any(|installed| installed == name)
    {
        return failed(
            &format!("{name} is not a plugin under development"),
            "NOT_INSTALLED",
        );
    }
    if let Err(failure) = authorize(dev, engine, exec, Action::Uninstall { name }).await {
        return failure;
    }
    let _busy = managed.packages.busy.lock().await;
    match managed.uninstall_from(&dev.packages, name, true).await {
        Ok(_) => ToolResult::ok(format!("Uninstalled {name}.")),
        Err(error) => failed(&error.message, &error.code),
    }
}

fn tool(kind: Kind, name: &str, description: &str, parameters: &str, executor: &DevTool) -> Tool {
    Tool {
        schema: ToolSchema {
            name: name.into(),
            description: description.into(),
            parameters: serde_json::from_str(parameters).expect("valid schema"),
        },
        executor: Arc::new(DevTool {
            kind,
            dev: executor.dev.clone(),
            managed: executor.managed.clone(),
            engine: executor.engine.clone(),
        }),
        // 不走会话的审批：执行时由按对话的允许把关（见模块说明）
        needs_approval: false,
    }
}

/// 登记四个工具（按需加载）。
pub(crate) fn register_tools(
    ctx: &Context,
    registry: &Arc<ToolRegistry>,
    dev: &Arc<DevPlugins>,
    managed: &Arc<Managed>,
    engine: &Arc<Engine>,
) -> anyhow::Result<()> {
    let base = DevTool {
        kind: Kind::Authorize,
        dev: Arc::downgrade(dev),
        managed: Arc::downgrade(managed),
        engine: Arc::downgrade(engine),
    };
    for tool in [
        tool(
            Kind::Authorize,
            AUTHORIZE,
            AUTHORIZE_DESCRIPTION,
            AUTHORIZE_PARAMETERS,
            &base,
        ),
        tool(
            Kind::Install,
            INSTALL,
            INSTALL_DESCRIPTION,
            INSTALL_PARAMETERS,
            &base,
        ),
        tool(
            Kind::Status,
            STATUS,
            STATUS_DESCRIPTION,
            STATUS_PARAMETERS,
            &base,
        ),
        tool(
            Kind::Uninstall,
            UNINSTALL,
            UNINSTALL_DESCRIPTION,
            UNINSTALL_PARAMETERS,
            &base,
        ),
    ] {
        registry.register_deferred(ctx, None, GROUP, tool)?;
    }
    registry.tool_group(
        ctx,
        GROUP,
        ToolGroup {
            purpose: GROUP_PURPOSE.into(),
            instructions: GROUP_INSTRUCTIONS.into(),
        },
    );
    Ok(())
}

/// 插件进程 stderr 最近的行（[`TsPlugins::recent_log`]）留多少。
pub(crate) const RECENT_LOG_CAPACITY: usize = 200;

/// 记下一行插件进程的 stderr，超出容量时丢掉最早的。
pub(crate) fn push_log(log: &Mutex<VecDeque<String>>, line: &str) {
    let mut log = log.lock().unwrap();
    if log.len() == RECENT_LOG_CAPACITY {
        log.pop_front();
    }
    log.push_back(line.to_owned());
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_refusal_holds_for_the_conversation_until_asked_again_later() {
        // 没拒绝过：照常问
        assert!(!refused(None, None, false));
        assert!(!refused(None, Some(3), true));
        // 拒绝过：安装、卸载在之后的轮次也不再问
        assert!(refused(Some(Some(3)), None, false));
        // 再申请：拒绝的那一轮不问，之后的轮次可以问
        assert!(refused(Some(Some(3)), Some(3), true));
        assert!(!refused(Some(Some(3)), Some(4), true));
        // 认不出轮次时不问
        assert!(refused(Some(None), Some(4), true));
        assert!(refused(Some(Some(3)), None, true));
    }

    #[test]
    fn long_reasons_keep_their_end() {
        assert_eq!(tail("short", 10), "short");
        assert_eq!(tail("abcdef", 3), "…def");
        // 不在多字节字符中间切开
        assert_eq!(tail("你好世界", 7), "…世界");
    }
}
