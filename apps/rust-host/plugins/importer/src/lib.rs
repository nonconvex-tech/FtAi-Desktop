//! 旧版数据导入（宿主协议 `ftaiImport.*`），照 0.12 的 `@ftai/plugin-importer`：0.11 直升 0.13 时把旧版的凭据、配置、项目、
//! 会话与定时任务导进 `FTAI_HOST_HOME`，规则见 apps/rust-host/plugins/importer/README.md。
//!
//! - 落点与 0.12 的导入器相同（0.12 与 Rust 宿主读写同一批文件），台账也是同一份：0.11 → 0.12 → 0.13 的用户不重复导入，
//!   装回 0.12 也认这里写的台账。
//! - 插件起来后就在后台开跑，不等它跑完：导入可能要几分钟，应用在导入期间照常可用。
//! - 每次启动都跑一轮，已完成的项跳过（[`runner`]，仅显式标记的旧版本错误记录会补跑）：用户回退旧版期间新增的数据，再升级时
//!   也能导进来。
//! - 旧数据只经 [`legacy_files`] 读取，从不改写，用户随时可以回退旧版本。
//! - 第一轮跑完的汇总经 ftai-account 埋点上报一次（[`telemetry`]）。
//! - 界面经 `watch` 看进度，经 `report` 取这一轮的报告，经 `rerun` 立即再跑一轮（如登录之后补导关联凭据），经
//!   `localStates` 取导入的会话与项目在旧版里的界面状态并入自己的偏好。宿主协议同名同形，界面从 0.12 宿主切过来只换连接。
//! - 宿主入口在 `FTAI_IMPORTER=1`（打包版）时组合本插件（同 0.12）。

pub mod errors;
pub mod import_config;
pub mod import_credentials;
pub mod import_local_state;
pub mod import_preferences;
pub mod import_projects;
pub mod import_providers;
pub mod import_schedules;
pub mod import_sessions;
pub mod ledger;
pub mod legacy;
pub mod legacy_files;
pub mod providers;
pub mod report;
pub mod runner;
pub mod schedule_rule;
pub mod session_assets;
pub mod session_changes;
pub mod session_check;
pub mod session_log;
pub mod session_settings;
pub mod session_tools;
pub mod targets;
pub mod telemetry;
pub mod types;

use std::path::PathBuf;
use std::sync::Arc;

use ftai_framework::{Context, PLUGINS, PluginSpec, ServiceKey};
use ftai_plugin_credentials_keyring::{CREDENTIAL_STORE, StoreState};
use ftai_profile::ProfilePatch;
use ftai_remote::{REMOTE, RemoteError};
use futures::StreamExt;
use parking_lot::Mutex;
use serde::Deserialize;
use tokio::sync::watch;
use tokio_util::sync::CancellationToken;

use crate::import_config::{ConfigTarget, config_steps};
use crate::import_credentials::{
    CredentialTarget, McpOAuthTarget, credential_step, mcp_oauth_step,
};
use crate::import_local_state::imported_local_states;
use crate::import_preferences::{PreferenceTarget, preference_step};
use crate::import_projects::project_step;
use crate::import_providers::provider_step_with_managed_presets;
use crate::import_schedules::{ScheduleStepOptions, ScheduleTarget, schedule_step};
use crate::import_sessions::{SessionStepOptions, SessionTarget, session_step};
use crate::ledger::Ledger;
use crate::legacy_files::LegacyFiles;
use crate::report::ReportBuilder;
use crate::runner::{ImportStep, RunOptions, run_import};
use crate::targets::{EXTRA_IMPORTERS, HOST_SERVICES, Targets, host_targets};
use crate::telemetry::{ImportTelemetry, summarize_round};
use crate::types::{ImportReport, ImportState, ImportStatus, ImportedLocalStates};

/// 导入服务。
pub const FTAI_IMPORT: ServiceKey<FtaiImport> = ServiceKey::new("ftaiImport");

/// 导入器版本，记进台账，与 0.12 的导入器同一个序列：导入规则有改动（如修了换算错误）时加一，报告据此区分各项是哪一版导入的。
pub const IMPORTER_VERSION: u64 = 2;

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Config {
    /// 宿主数据目录（`FTAI_HOST_HOME`）：台账在 `storages/ftai_import/`。
    pub home: PathBuf,
    /// 旧版的数据目录（`~/.ftai`）。
    pub ftai_home: PathBuf,
    /// 旧版 Electron userData 下的 `preferences.json`；不给出时不读偏好。
    #[serde(default)]
    pub preferences_file: Option<PathBuf>,
}

pub struct FtaiImport {
    ctx: Context,
    /// 旧数据的唯一读取入口，交给各类数据的导入单元。
    legacy: Arc<LegacyFiles>,
    ledger: Arc<Ledger>,
    /// 导入写入的宿主服务。
    targets: Targets,
    /// 默认模型所在的 profile 补丁。
    profile: ProfilePatch,
    status: watch::Sender<ImportStatus>,
    /// 这一轮每一项的结果，供 `report`；每轮开始时重来。
    results: Mutex<ReportBuilder>,
    /// 导入汇总的埋点；存储打不开时没有，不拦住导入。
    telemetry: Option<ImportTelemetry>,
    /// 停用或退出时中止正在跑的一轮，之后不再开新的一轮。
    signal: CancellationToken,
}

impl FtaiImport {
    /// 各类数据按执行顺序：凭据 → 配置 → 项目 → 会话（连同进行中的 goal）→ 定时任务（要挂到会话上）→ 团队服务的空间 → 团队会话
    /// （要等空间与会话都导完）。
    /// 提供方在默认模型与会话之前：它们的模型选择按台账里提供方的对应查路由。
    fn steps(&self) -> Vec<ImportStep> {
        let (legacy, targets) = (&self.legacy, &self.targets);
        let extra = self.ctx.get(EXTRA_IMPORTERS);
        let extra_builtins: Arc<Vec<(String, String)>> = Arc::new(
            extra
                .as_ref()
                .map(|ext| ext.builtin_routes())
                .unwrap_or_default(),
        );
        let managed_presets = extra
            .as_ref()
            .map(|ext| ext.managed_preset_ids())
            .unwrap_or_default();
        let ledger = self.ledger.clone();
        let route_of: import_preferences::RouteOf = Arc::new(move |name: &str, model: &str| {
            providers::route_of_with_builtins(&ledger, name, model, &extra_builtins)
        });
        let mut steps = vec![credential_step(
            legacy.clone(),
            CredentialTarget {
                account: targets.account.clone(),
                desktop: targets.desktop.clone(),
                data_sources: targets.data_sources.clone(),
                extra,
            },
        )];
        steps.push(provider_step_with_managed_presets(
            legacy.clone(),
            targets.providers.clone(),
            managed_presets,
        ));
        steps.push(preference_step(
            legacy.clone(),
            PreferenceTarget {
                profile: self.profile.clone(),
                route_of: route_of.clone(),
                plugins: targets.plugins.clone(),
            },
        ));
        steps.extend(config_steps(
            legacy.clone(),
            ConfigTarget {
                memory: targets.memory.clone(),
                packs: targets.packs.clone(),
                skills: targets.skills.clone(),
                mcp: targets.mcp.clone(),
                ftai_home: legacy.root().to_string_lossy().into_owned(),
            },
        ));
        steps.push(mcp_oauth_step(
            legacy.clone(),
            McpOAuthTarget {
                mcp: targets.mcp.clone(),
                now: now_millis,
            },
        ));
        steps.push(project_step(legacy.clone(), targets.workspaces.clone()));
        steps.push(session_step(
            legacy.clone(),
            SessionTarget {
                store: targets.sessions.clone(),
                workspaces: targets.workspaces.clone(),
                attachments: targets.attachments.clone(),
                changes: targets.changes.clone(),
                default_directory: targets.default_directory.clone(),
                catalog_changed: targets.catalog_changed.clone(),
            },
            SessionStepOptions {
                importer: IMPORTER_VERSION,
                route_of: route_of.clone(),
            },
        ));
        steps.push(schedule_step(
            legacy.clone(),
            ScheduleTarget {
                schedules: targets.schedules.clone(),
                store: targets.sessions.clone(),
                workspaces: targets.workspaces.clone(),
                default_directory: targets.default_directory.clone(),
                catalog_changed: targets.catalog_changed.clone(),
            },
            ScheduleStepOptions {
                importer: IMPORTER_VERSION,
                ledger: self.ledger.clone(),
                route_of: route_of.clone(),
            },
        ));
        steps
    }

    /// 当前进度。
    pub fn status(&self) -> ImportStatus {
        self.status.borrow().clone()
    }

    /// 立即再跑一轮：已完成的跳过，跳过与失败的重新判断。正在跑或已经停用时什么也不做；进展经 `watch` 推送。
    pub fn rerun(self: &Arc<Self>) {
        if self.signal.is_cancelled() {
            return;
        }
        // 判断与改成 `running` 在同一次修改里：连点两次也只开一轮
        let started = self.status.send_if_modified(|status| {
            if status.state == ImportState::Running {
                return false;
            }
            *status = ImportStatus {
                state: ImportState::Running,
                steps: Vec::new(),
            };
            true
        });
        if started {
            let import = self.clone();
            self.ctx.spawn(async move { import.run().await });
        }
    }

    /// 这一轮的导入报告：跑的过程中逐项累积，跑完即完整的一份。
    pub fn report(&self) -> ImportReport {
        self.results.lock().report(self.status())
    }

    /// 已导入的会话与项目在旧版里存在界面一侧的状态，每次从旧数据重新算。界面在每轮导入结束后取一次，并入自己的偏好。
    pub async fn local_states(&self) -> Result<ImportedLocalStates, RemoteError> {
        imported_local_states(&self.legacy, &self.ledger)
            .await
            .map_err(|error| RemoteError::new(error.code, error.message))
    }

    /// 跑一轮（状态已经是 `running`）。台账写不进去时这一轮停下，下次启动重来。
    async fn run(&self) {
        // 等待可选导入扩展插件注册完成后再构建导入步骤。
        if let Some(plugins) = self.ctx.get(PLUGINS) {
            plugins.all_settled().await;
        }
        // 凭据这次存不下：导进来的退出就没了，却会记成已导入。等能存下的那次启动再导
        if let Some(store) = self.ctx.get(CREDENTIAL_STORE)
            && store.checked().await != StoreState::Saved
        {
            tracing::warn!("ftai-import: credentials cannot be saved; importing next time");
            self.status.send_replace(ImportStatus {
                state: ImportState::Idle,
                steps: Vec::new(),
            });
            return;
        }
        *self.results.lock() = ReportBuilder::default();
        let steps = self.steps();
        let started = std::time::Instant::now();
        let now = || now_millis() as u64;
        let result = run_import(
            &steps,
            &self.ledger,
            RunOptions {
                importer: IMPORTER_VERSION,
                signal: self.signal.clone(),
                on_progress: &mut |status| {
                    self.status.send_replace(status);
                },
                on_failure: &mut |kind, key, failure| {
                    let key = key.map(|key| format!(" \"{key}\"")).unwrap_or_default();
                    tracing::warn!(
                        "ftai-import: {kind}{key} failed ({}): {}",
                        failure.code,
                        failure.message
                    );
                },
                on_result: &mut |kind, key, label, record| {
                    self.results.lock().add(kind, key, label, record);
                },
                now: &now,
            },
        )
        .await;
        match result {
            Ok(status) => {
                // 与 0.12 的日志同一行写法：跑批脚本按它认出一轮结束
                let counts: Vec<String> = status
                    .steps
                    .iter()
                    .map(|step| {
                        format!(
                            "{} {}/{} skipped {} failed {}{}",
                            step.kind,
                            step.done,
                            step.total,
                            step.skipped,
                            step.failed,
                            if step.error.is_some() {
                                " (unreadable)"
                            } else {
                                ""
                            }
                        )
                    })
                    .collect();
                let state = match status.state {
                    ImportState::Finished => "finished",
                    _ => "stopped",
                };
                let summary = if counts.is_empty() {
                    String::new()
                } else {
                    format!(": {}", counts.join("; "))
                };
                tracing::info!("ftai-import: {state}{summary}");
                let finished = status.state == ImportState::Finished;
                self.status.send_replace(status);
                if let Some(telemetry) = self.telemetry.as_ref().filter(|_| finished) {
                    // 埋点出错不影响导入，这一轮照样算跑完
                    let summary = || {
                        let duration =
                            u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX);
                        summarize_round(&self.report(), IMPORTER_VERSION, duration)
                    };
                    if let Err(error) = telemetry.round_finished(summary).await {
                        tracing::warn!(
                            "ftai-import: could not record the import summary: {error:#}"
                        );
                    }
                }
            }
            Err(error) => {
                self.status
                    .send_modify(|status| status.state = ImportState::Stopped);
                tracing::error!("ftai-import: run aborted: {error:#}");
            }
        }
    }
}

/// 毫秒时间戳。
fn now_millis() -> f64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0.0, |elapsed| elapsed.as_millis() as f64)
}

/// 导入器：写进宿主里持有各份数据的插件（[`targets::host_targets`]），它们全部就绪才起来。
pub fn plugin() -> PluginSpec {
    spec(|ctx, config| host_targets(ctx, &config.home)).inject(&HOST_SERVICES)
}

/// 写进给定落点的导入器（测试用）。
pub fn plugin_with(targets: Targets) -> PluginSpec {
    spec(move |_, _| Ok(targets.clone())).inject(&[REMOTE.name()])
}

fn spec(
    targets: impl Fn(&Context, &Config) -> anyhow::Result<Targets> + Send + Sync + 'static,
) -> PluginSpec {
    let targets = Arc::new(targets);
    PluginSpec::new("importer", move |ctx: Context, config: Config| {
        let targets = targets.clone();
        async move {
            let targets = targets(&ctx, &config)?;
            start(ctx, config, targets)
        }
    })
}

fn start(ctx: Context, config: Config, targets: Targets) -> anyhow::Result<()> {
    let remote = ctx
        .get(REMOTE)
        .ok_or_else(|| anyhow::anyhow!("remote is not provided"))?;
    let storages = ftai_storage::storages_dir(&config.home);
    let ledger = Ledger::open(&storages)?;
    // 埋点的存储打不开（文件损坏等）不能拦住导入
    let telemetry = ImportTelemetry::open(&storages, targets.account.clone())
        .inspect_err(|error| {
            tracing::warn!("ftai-import: could not open the import telemetry store: {error:#}");
        })
        .ok();
    let (status, _) = watch::channel(ImportStatus::idle());
    let import = Arc::new(FtaiImport {
        ctx: ctx.clone(),
        legacy: Arc::new(LegacyFiles::new(
            &config.ftai_home,
            config.preferences_file.as_deref(),
        )),
        ledger: Arc::new(ledger),
        targets,
        profile: ProfilePatch::new(&config.home),
        status,
        results: Mutex::new(ReportBuilder::default()),
        telemetry,
        signal: CancellationToken::new(),
    });
    let signal = import.signal.clone();
    ctx.effect(move || signal.cancel());
    ctx.provide(FTAI_IMPORT, import.clone())?;

    let shared = import.clone();
    remote.call(&ctx, "ftaiImport.rerun", move |(): ()| {
        let import = shared.clone();
        async move {
            import.rerun();
            Ok::<_, RemoteError>(())
        }
    })?;
    let shared = import.clone();
    remote.call(&ctx, "ftaiImport.report", move |(): ()| {
        let import = shared.clone();
        async move { Ok::<_, RemoteError>(import.report()) }
    })?;
    let shared = import.clone();
    remote.call(&ctx, "ftaiImport.localStates", move |(): ()| {
        let import = shared.clone();
        async move { import.local_states().await }
    })?;
    let shared = import.clone();
    remote.stream(&ctx, "ftaiImport.watch", move |(): ()| {
        // 先推一份当前快照，之后每次变化推一份（快照可能合并连续的多次变化）
        let mut changes = shared.status.subscribe();
        changes.mark_changed();
        futures::stream::unfold(changes, |mut changes| async move {
            changes.changed().await.ok()?;
            let status = changes.borrow_and_update().clone();
            Some((Ok::<_, RemoteError>(status), changes))
        })
        .boxed()
    })?;

    // 起来后就在后台开跑，不等它跑完
    import.rerun();
    Ok(())
}
