//! 无头跑批：用一份旧版数据样本跑一轮完整的导入，写进给定的 `FTAI_HOST_HOME`，供与 0.12 导入器（`run-sample.mjs`）的输出对照。
//!
//! ```text
//! cargo run -p ftai-plugin-importer --example run_sample -- <样本目录> <FTAI_HOST_HOME> [应用名]
//! ```
//!
//! - 组合导入要写的那些插件，配置照宿主入口（`crates/host/src/lib.rs` 的 `composition`）的对应行，只是不起 MCP 服务器
//!   （不执行样本里的命令）。凭据存在 `FTAI_HOST_HOME` 下的文件里，不碰钥匙串；没有 TS 插件进程，「功能」开关一项记
//!   `plugin-manager-unavailable`；旧登录令牌同 `run-sample.mjs` 答没有。
//! - 不组合远程控制：导入器连同例子都不依赖它的包（删包时导入器照样能编译），旧版开着远程控制时那一项记 `plugin-unavailable`。
//! - 样本只读：`FTAI_HOME` 与旧偏好指向样本，`FTAI_HOST_HOME` 是另给的目录，可以是已经跑过一轮的（核对重跑是空操作）。
//! - 宿主的当前目录是没有项目目录的会话的默认工作目录（同宿主入口），与 0.12 对照时从同一个目录启动。
//! - 只打印各类计数与汇总（同导入汇总的埋点，只有数量、原因码与错误码），不打印旧数据的内容。

use std::path::PathBuf;
use std::sync::Arc;
use std::time::{Duration, Instant};

use ftai_agent::remote::EngineConfig;
use ftai_framework::{App, PluginStatus};
use ftai_llm::routes::{LLM, ModelRoutes};
use ftai_plugin_importer::targets::{FTAI_LEGACY_DESKTOP, LegacyDesktop};
use ftai_plugin_importer::telemetry::summarize_round;
use ftai_plugin_importer::types::ImportState;
use ftai_plugin_importer::{FTAI_IMPORT, IMPORTER_VERSION};
use ftai_remote::{REMOTE, Remote};
use futures::future::BoxFuture;
use serde_json::{Value, json};

const RUN_TIMEOUT: Duration = Duration::from_secs(10 * 60);

/// 跑批没有旧版的 localStorage：同主进程读不到时一样答没有。
struct NoLegacyToken;

impl LegacyDesktop for NoLegacyToken {
    fn read_user_token(&self) -> BoxFuture<'_, anyhow::Result<Option<String>>> {
        Box::pin(async { Ok(None) })
    }
}

fn home_dir() -> anyhow::Result<PathBuf> {
    std::env::var_os("HOME")
        .or_else(|| std::env::var_os("USERPROFILE"))
        .map(PathBuf::from)
        .ok_or_else(|| anyhow::anyhow!("cannot locate the home directory"))
}

/// 应用自带的 Skill 与能力包：同宿主入口由环境变量给出，没给时用仓库里随宿主分发的 `apps/rust-host/builtin/<kind>`。
fn builtin_dir(variable: &str, kind: &str) -> Option<PathBuf> {
    std::env::var_os(variable)
        .filter(|dir| !dir.is_empty())
        .map(PathBuf::from)
        .or_else(|| {
            let dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
                .join("../../builtin")
                .join(kind);
            dir.is_dir().then_some(dir)
        })
}

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let [sample, data_home, rest @ ..] = args.as_slice() else {
        anyhow::bail!("usage: run_sample <sample-dir> <host-home> [app name]");
    };
    let app_name = rest.first().map_or("FtAi Desktop", String::as_str);
    let ftai_home = PathBuf::from(sample).join("ftai");
    let preferences = PathBuf::from(sample)
        .join("userData")
        .join(app_name)
        .join("preferences.json");
    anyhow::ensure!(
        ftai_home.is_dir(),
        "not a sample directory (missing ftai/): {sample}"
    );
    let data_home = PathBuf::from(data_home);
    std::fs::create_dir_all(&data_home)?;
    let started = Instant::now();

    let app = App::new();
    let remote = Arc::new(Remote::default());
    app.context().provide(REMOTE, remote)?;
    app.context()
        .provide(LLM, Arc::new(ModelRoutes::default()))?;
    app.context().provide(
        FTAI_LEGACY_DESKTOP,
        Arc::new(NoLegacyToken) as Arc<dyn LegacyDesktop>,
    )?;
    app.register(ftai_agent::remote::plugin(EngineConfig {
        data_home: data_home.clone(),
        agents_home: home_dir()?.join(".agents"),
        default_cwd: std::env::current_dir()?,
        http: ftai_llm::http_client()?,
    }))?;
    app.register(ftai_agent::fs::plugin())?;
    app.register(ftai_agent::attachments::plugin())?;
    app.register(ftai_plugin_credentials_keyring::file_plugin())?;
    app.register(ftai_plugin_network::plugin())?;
    app.register(ftai_plugin_workspace::plugin())?;
    app.register(ftai_plugin_schedule::plugin())?;
    app.register(ftai_plugin_workspace_changes::plugin())?;
    app.register(ftai_plugin_memory::plugin())?;
    app.register(ftai_plugin_mcp::plugin())?;
    app.register(ftai_plugin_skills::plugin())?;
    app.register(ftai_plugin_packs::plugin())?;
    app.register(ftai_plugin_ftai_account::plugin())?;
    app.register(ftai_plugin_data_sources::plugin())?;
    app.register(ftai_plugin_providers::plugin())?;
    app.register(ftai_plugin_sessions::plugin())?;
    app.register(ftai_plugin_importer::plugin())?;
    let rows = [
        ("agent", Value::Null),
        ("fs", Value::Null),
        ("attachments", json!({ "home": data_home })),
        ("credentials-file", json!({ "home": data_home })),
        (
            "network",
            json!({ "configPath": ftai_home.join("desktop/fetch-proxy.json") }),
        ),
        ("workspace", json!({ "home": data_home })),
        ("ftai-account", json!({ "home": data_home })),
        (
            "data-sources",
            json!({
                "ftaiHome": ftai_home,
                "statePath": data_home.join("data-sources.json"),
                "legacyPreferencesPath": preferences,
            }),
        ),
        ("schedule", json!({ "home": data_home })),
        ("workspace-changes", json!({ "home": data_home })),
        (
            "memory",
            json!({
                "ftaiHome": ftai_home,
                "statePath": data_home.join("memories.json"),
            }),
        ),
        (
            "mcp",
            json!({ "configPath": data_home.join("mcp.json"), "startServers": false }),
        ),
        (
            "skills",
            json!({
                "ftaiHome": ftai_home,
                "statePath": data_home.join("skills.json"),
                "agentsHome": home_dir()?.join(".agents"),
                "builtinDir": builtin_dir("FTAI_SKILLS_BUILTIN_DIR", "skills"),
            }),
        ),
        (
            "packs",
            json!({
                "ftaiHome": ftai_home,
                "statePath": data_home.join("packs.json"),
                "builtinDir": builtin_dir("FTAI_PACKS_BUILTIN_DIR", "packs"),
            }),
        ),
        ("providers", json!({ "home": data_home })),
        ("sessions", json!({ "home": data_home })),
        (
            "importer",
            json!({ "home": data_home, "ftaiHome": ftai_home, "preferencesFile": preferences }),
        ),
    ];
    app.compose(&rows)?;
    // 插件按依赖的就绪先后起来：等导入服务出现；超时时列出没起来的插件
    let deadline = Instant::now() + Duration::from_secs(30);
    let import = loop {
        if let Some(import) = app.context().get(FTAI_IMPORT) {
            break import;
        }
        if Instant::now() > deadline {
            let pending: Vec<String> = rows
                .iter()
                .filter_map(|(name, _)| {
                    let status = app.status(name)?;
                    (status != PluginStatus::Active).then(|| format!("{name}: {status:?}"))
                })
                .collect();
            anyhow::bail!("the importer did not start ({})", pending.join("; "));
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    };
    let status = loop {
        let status = import.status();
        if matches!(status.state, ImportState::Finished | ImportState::Stopped) {
            break status;
        }
        anyhow::ensure!(
            started.elapsed() < RUN_TIMEOUT,
            "import did not finish within {RUN_TIMEOUT:?}"
        );
        tokio::time::sleep(Duration::from_millis(100)).await;
    };
    let counts: Vec<String> = status
        .steps
        .iter()
        .map(|step| {
            format!(
                "{} {}/{} skipped {} failed {}",
                step.kind, step.done, step.total, step.skipped, step.failed
            )
        })
        .collect();
    println!(
        "{:?} in {:.1}s — {}",
        status.state,
        started.elapsed().as_secs_f64(),
        counts.join("; ")
    );
    let summary = summarize_round(&import.report(), IMPORTER_VERSION, 0);
    for (key, value) in summary
        .iter()
        .filter(|(key, _)| key.starts_with("skipped.") || key.starts_with("failed."))
    {
        println!("  {key}: {value}");
    }
    app.shutdown();
    Ok(())
}
