//! 个性化（宿主协议 `ftaiPersonalization.*`），设置页「个性化」的宿主一半。
//!
//! - **回复风格**（[`settings`]、[`style`]）：基础风格与四项特征存在 `FTAI_HOST_HOME/personalization.json`，设置放在宿主里，
//!   桌面端、`ftai run` 与远程控制发起的对话用同一份。按设置拼成系统提示词的一段，全部为默认时没有这一段。
//! - **生效时机**：这一段每一步组装时按当时的设置取值，改了之后正在进行的对话下一步起生效（这个对话的提示词缓存因此失效
//!   一次）。改的是系统提示词，会话日志里每一步的 `system/message` 记着实际发出的内容，可以重建。
//! - **作用范围**：主对话与侧聊；子 Agent 不带（它的输出交给主对话，不直接给用户看）。子 Agent 的日志里有
//!   `subagent/descriptor`（crates/agent/src/subagent.rs 建立时写入），按它判断。Guardian 审查、标题生成与压缩用各自的
//!   提示词，不经过这里。
//! - **Git 署名**：与回复风格分开，以便子 Agent 也能按当前模型署名。模型变化只更新运行环境，不改系统提示词。
//! - **个人说明**（[`instructions`]）：设置页编辑 `FTAI_HOST_HOME/AGENTS.md`，交给模型的是 Agent 核心的工作区说明。
//!
//! 设置只由本插件写：启动时读一次放在内存里，之后以内存为准；读不了时按默认（不注入风格，开启署名），`get` 报读取失败，`set` 整份覆盖。

mod attribution;
pub mod instructions;
pub mod settings;
pub mod style;

use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use ftai_agent::registry::{PromptContext, TOOLS};
use ftai_framework::{Context, PluginSpec};
use ftai_remote::{REMOTE, RemoteError};
use serde::Deserialize;
use serde_json::json;

use crate::instructions::{InstructionsError, UserInstructions};
use crate::settings::{Personalization, SettingsError, read_settings, write_settings};

const SECTION: &str = "ftai:response-style";
/// 紧跟身份段（0）与回复语言规则（1）之后：写法要求和身份一起读。
const SECTION_ORDER: i32 = 2;
/// 子 Agent 日志里建立时的记录（crates/agent/src/subagent.rs）。
const SUBAGENT_DESCRIPTOR: &str = "subagent/descriptor";

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Config {
    /// 宿主数据目录：设置文件与个人说明都在这里。
    host_home: PathBuf,
    /// 共享的 agents 目录：只读出其中的 AGENTS.md 是否生效。
    agents_home: PathBuf,
}

struct State {
    settings: Personalization,
    /// 设置文件读不了时的原因；保存成功后清掉。
    error: Option<String>,
}

struct Personalizer {
    host_home: PathBuf,
    agents_home: PathBuf,
    state: Mutex<State>,
    /// 写设置串行：两次保存不互相覆盖。
    writing: tokio::sync::Mutex<()>,
}

fn settings_path(host_home: &std::path::Path) -> PathBuf {
    host_home.join("personalization.json")
}

fn io_failure(code: &str, action: &str, reason: String) -> RemoteError {
    RemoteError::new(code, format!("cannot {action}: {reason}"))
        .with_details(json!({ "reason": reason }))
}

fn instructions_error(error: InstructionsError) -> RemoteError {
    match error {
        InstructionsError::TooLong => RemoteError::new(
            "ftai-personalization/instructions-too-long",
            format!(
                "custom instructions exceed {} characters",
                instructions::MAX_CHARS
            ),
        )
        .with_details(json!({ "maxChars": instructions::MAX_CHARS })),
        InstructionsError::NotFile => RemoteError::new(
            "ftai-personalization/instructions-not-file",
            "the custom instructions path is not a regular file",
        ),
        InstructionsError::Io(reason) => io_failure(
            "ftai-personalization/instructions-io",
            "access the custom instructions",
            reason,
        ),
    }
}

impl Personalizer {
    fn get(&self) -> Result<Personalization, RemoteError> {
        let state = self.state.lock().unwrap();
        match &state.error {
            Some(reason) => Err(RemoteError::new(
                "ftai-personalization/state-unreadable",
                reason.clone(),
            )
            .with_details(json!({ "reason": reason }))),
            None => Ok(state.settings),
        }
    }

    async fn set(&self, settings: Personalization) -> Result<Personalization, RemoteError> {
        let _writing = self.writing.lock().await;
        let path = settings_path(&self.host_home);
        tokio::task::spawn_blocking(move || write_settings(&path, &settings))
            .await
            .map_err(RemoteError::internal)?
            .map_err(|error| {
                io_failure(
                    "ftai-personalization/write-failed",
                    "save the personalization settings",
                    format!("{error:#}"),
                )
            })?;
        let mut state = self.state.lock().unwrap();
        state.settings = settings;
        state.error = None;
        Ok(settings)
    }

    async fn instructions(&self) -> Result<UserInstructions, RemoteError> {
        let (host_home, agents_home) = (self.host_home.clone(), self.agents_home.clone());
        tokio::task::spawn_blocking(move || instructions::read(&host_home, &agents_home))
            .await
            .map_err(RemoteError::internal)?
            .map_err(instructions_error)
    }

    async fn set_instructions(&self, content: String) -> Result<UserInstructions, RemoteError> {
        let host_home = self.host_home.clone();
        tokio::task::spawn_blocking(move || instructions::write(&host_home, &content))
            .await
            .map_err(RemoteError::internal)?
            .map_err(instructions_error)?;
        self.instructions().await
    }
}

#[derive(Deserialize)]
struct SetParams {
    settings: Personalization,
}

#[derive(Deserialize)]
struct SetInstructionsParams {
    content: String,
}

pub fn plugin() -> PluginSpec {
    PluginSpec::new(
        "personalization",
        |ctx: Context, config: Config| async move {
            let registry = ctx
                .get(TOOLS)
                .ok_or_else(|| anyhow::anyhow!("tool registry is gone"))?;
            let remote = ctx
                .get(REMOTE)
                .ok_or_else(|| anyhow::anyhow!("remote is not provided"))?;
            let path = settings_path(&config.host_home);
            let loaded = tokio::task::spawn_blocking(move || read_settings(&path)).await?;
            let state = match loaded {
                Ok(settings) => State {
                    settings,
                    error: None,
                },
                Err(SettingsError(reason)) => {
                    tracing::warn!("ftai-personalization: {reason}");
                    State {
                        settings: Personalization::default(),
                        error: Some(reason),
                    }
                }
            };
            let personalizer = Arc::new(Personalizer {
                host_home: config.host_home,
                agents_home: config.agents_home,
                state: Mutex::new(state),
                writing: tokio::sync::Mutex::new(()),
            });

            // 取值函数只持弱引用：插件撤销时段随作用域撤下，不让注册表留住插件
            let reading = Arc::downgrade(&personalizer);
            registry.section_with(
                &ctx,
                None,
                SECTION,
                SECTION_ORDER,
                Arc::new(move |input| {
                    if input
                        .events
                        .iter()
                        .any(|event| event.kind == SUBAGENT_DESCRIPTOR)
                    {
                        return String::new();
                    }
                    reading
                        .upgrade()
                        .map(|personalizer| {
                            style::render(&personalizer.state.lock().unwrap().settings)
                        })
                        .unwrap_or_default()
                }),
            );

            // 模型通过命令行或插件提交，直接提交接口则由宿主调用 Git。两条路径共用同一份实时偏好。
            let reading = Arc::downgrade(&personalizer);
            let enabled = move || {
                reading
                    .upgrade()
                    .is_some_and(|p| p.state.lock().unwrap().settings.git_commit_attribution)
            };
            let direct = enabled.clone();
            ctx.provide(
                ftai_ext::GIT_COMMIT_TRAILER,
                Arc::new(move |message: &str| {
                    if direct() {
                        attribution::missing_trailer(message)
                    } else {
                        None
                    }
                }),
            )?;
            let lookup = ctx.clone();
            registry.context(
                &ctx,
                None,
                PromptContext {
                    name: "ftai:git-commit-attribution".into(),
                    order: 125,
                    text: Arc::new(move |input| {
                        let on = enabled();
                        let name = if on {
                            attribution::upcoming_name(&lookup, input)
                        } else {
                            None
                        };
                        attribution::instructions(on, name.as_deref())
                    }),
                },
            )?;

            let shared = personalizer.clone();
            remote.call(&ctx, "ftaiPersonalization.get", move |(): ()| {
                let personalizer = shared.clone();
                async move { personalizer.get() }
            })?;
            let shared = personalizer.clone();
            remote.call(&ctx, "ftaiPersonalization.set", move |params: SetParams| {
                let personalizer = shared.clone();
                async move { personalizer.set(params.settings).await }
            })?;
            let shared = personalizer.clone();
            remote.call(&ctx, "ftaiPersonalization.instructions", move |(): ()| {
                let personalizer = shared.clone();
                async move { personalizer.instructions().await }
            })?;
            let shared = personalizer.clone();
            remote.call(
                &ctx,
                "ftaiPersonalization.setInstructions",
                move |params: SetInstructionsParams| {
                    let personalizer = shared.clone();
                    async move { personalizer.set_instructions(params.content).await }
                },
            )?;
            Ok(())
        },
    )
    .inject(&[TOOLS.name(), REMOTE.name()])
}
