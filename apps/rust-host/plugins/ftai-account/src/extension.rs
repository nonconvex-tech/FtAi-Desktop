//! 账号插件的可选扩展点。
//!
//! 默认不注入任何扩展；下游发行版可通过 [`crate::FtaiAccount::register_extension`]
//! 挂载自定义的托管模型通道、CLI 登录后置凭据步骤以及远程配对附加凭据交接逻辑。

use futures::future::BoxFuture;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use ts_rs::TS;

use ftai_remote::{ErrorCategory, RemoteError};

use crate::types::{FtaiSession, ModelsFailureCode};

/// 配置中心里随模型清单一起取的两项：新会话的默认模型与 Orchestrator 的模型对。取不到时为 `None`，按没配处理。
#[derive(Debug, Clone, Default)]
pub struct ModelConfigs {
    pub default_model: Option<Value>,
    pub orchestrators: Option<Value>,
}

/// 通过远程添加码接入新机器时，附加凭据交接的去向。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum JoinCredentialOutcome {
    /// 这次连接没有共享附加凭据。
    #[default]
    None,
    /// 对端已校验并保存。
    Stored,
    /// 对端未保存（校验未通过、已切换账号或扩展不可用）。
    Rejected,
}

/// CLI 登录后置凭据检查结论。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "status", rename_all = "snake_case")]
pub enum CliCredentialCheck {
    /// 当前会话不需要额外的凭据步骤。
    NotRequired,
    /// 本机已具备可用的附加凭据。
    Valid {
        /// 向导步骤标题（按请求语言本地化）。
        #[serde(rename = "stepLabel")]
        step_label: String,
    },
    /// 需要用户交互式粘贴附加凭据。
    Needed {
        /// 向导步骤标题（按请求语言本地化）。
        #[serde(rename = "stepLabel")]
        step_label: String,
        /// 缺少或失效时的提示说明。
        #[serde(rename = "neededMessage")]
        needed_message: String,
        /// 提示用户输入时的引导文案。
        prompt: String,
        /// 输入框下方的操作提示（如跳过快捷键说明）。
        hint: String,
        /// 用户跳过或非交互终端结束时的提示模板（`{command}` 占位符由 CLI 替换为重跑命令）。
        #[serde(rename = "skippedMessage")]
        skipped_message: String,
        /// 校验或保存时服务端不可达的提示模板（`{command}` 占位符由 CLI 替换为重跑命令）。
        #[serde(rename = "uncheckedMessage")]
        unchecked_message: String,
    },
    /// 核对时连不上服务：账号已登录，现在说不准附加凭据能不能用。
    Unchecked {
        /// 给用户的说明模板（`{command}` 占位符由 CLI 替换为重跑命令）。
        message: String,
    },
}

/// CLI 提交附加凭据的结论。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "status", rename_all = "snake_case")]
pub enum CliCredentialSubmit {
    /// 校验通过并已保存。
    Saved { message: String },
    /// 凭据本身被服务端拒绝，允许用户重新输入。
    Rejected { message: String },
}

/// `ftai status` 输出中的附加状态行。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CliStatusLine {
    pub label: String,
    /// 状态说明（按请求语言本地化）。取状态失败时是给日志看的说明，命令行改用 `error` 翻译。
    pub detail: String,
    /// 取状态失败时的错误：命令行按错误码翻译，与 `ftai status` 的其他行说法一致。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<RemoteError>,
}

/// 账号插件的可选扩展实现。
pub trait AccountExtension: Send + Sync {
    /// 登录会话即将对外发布前调用（持账号身份锁），可用于按用户归属清理或重算本机凭据状态。
    fn on_session_change<'a>(
        &'a self,
        _previous_user_id: Option<&'a str>,
        _session: Option<&'a FtaiSession>,
    ) -> BoxFuture<'a, Result<(), RemoteError>> {
        Box::pin(async { Ok(()) })
    }

    /// 是否由本扩展接管当前登录会话的托管模型路由；返回 `true` 时 `ftai-account` 不再发布默认的 `ftai` 路由。
    fn handles_session(&self, _session: &FtaiSession) -> bool {
        false
    }

    /// 同步扩展托管的模型路由、默认模型、Orchestrator 模型对以及缺路由原因。
    /// `session` 为 `None` 或不被本扩展接管时应撤下扩展路由。
    /// `configs` 与调用方同时开始拉取：先发起自己的清单请求再等它，两者并行，不要先等配置再拉清单。
    fn sync_models<'a>(
        &'a self,
        _session: Option<&'a FtaiSession>,
        _unverified: Option<ModelsFailureCode>,
        _configs: BoxFuture<'a, ModelConfigs>,
    ) -> BoxFuture<'a, Result<(), RemoteError>> {
        Box::pin(async { Ok(()) })
    }

    /// 启动时先发布上次拉到的模型清单（[`crate::FtaiAccount::last_known`]），不等网络。发布了返回 `true`，随后照常
    /// [`AccountExtension::sync_models`]；没有可用的返回 `false`。只在接管 `session` 时调用。
    fn restore_models(&self, _session: &FtaiSession, _configs: ModelConfigs) -> bool {
        false
    }

    /// 接管当前会话时，从配置中心的一项模型配置（同新会话默认模型的写法）里取本扩展路由的模型
    /// （`ftaiConfiguredModels.get`）；只认路由当前清单里有的模型，没有时为 `None`。
    fn configured_model(&self, _config: Option<&Value>) -> Option<ftai_ext::ModelRef> {
        None
    }

    /// 可选的文档 OCR 识别模型 `(provider, model)`。
    fn ocr_model(&self) -> Option<(String, String)> {
        None
    }

    /// 可选的审批模型配置字段名：给定模型路由名，返回服务端审批配置对象中的对应字段名。
    fn approval_model_field(&self, _route: &str) -> Option<&'static str> {
        None
    }

    /// 兼容旧版客户端传入的提供方显示名 → 当前路由名映射。
    fn legacy_route_alias(&self, _legacy_name: &str) -> Option<&'static str> {
        None
    }

    /// 远程控制控制端在 `join/complete` 握手阶段构造附加参数。
    fn prepare_join_payload(&self, _share: bool) -> BoxFuture<'static, Map<String, Value>> {
        Box::pin(async { Map::new() })
    }

    /// 远程控制被控端处理 `join/complete` 收到的附加参数，返回要回传给对端的 JSON 字段与本地交接结论。
    fn apply_join_payload(
        &self,
        _params: Value,
    ) -> BoxFuture<'static, (Map<String, Value>, JoinCredentialOutcome)> {
        Box::pin(async { (Map::new(), JoinCredentialOutcome::None) })
    }

    /// 远程控制控制端解析被控端在 `join/complete` 返回的附加结果。
    fn parse_join_result(&self, _result: &Value) -> JoinCredentialOutcome {
        JoinCredentialOutcome::None
    }

    /// CLI 登录后检查是否需要交互式补充凭据。
    fn cli_check_credential<'a>(
        &'a self,
        _lang: &'a str,
    ) -> BoxFuture<'a, Result<CliCredentialCheck, RemoteError>> {
        Box::pin(async { Ok(CliCredentialCheck::NotRequired) })
    }

    /// CLI 提交用户输入的附加凭据。
    fn cli_submit_credential<'a>(
        &'a self,
        _value: &'a str,
        _lang: &'a str,
    ) -> BoxFuture<'a, Result<CliCredentialSubmit, RemoteError>> {
        Box::pin(async {
            Err(RemoteError::new(
                "ftai-account/unsupported",
                "no credential extension is registered",
            )
            .classified(ErrorCategory::Incompatible, &[]))
        })
    }

    /// `ftai status` 输出中附加的状态行。
    fn cli_status_lines<'a>(&'a self, _lang: &'a str) -> BoxFuture<'a, Vec<CliStatusLine>> {
        Box::pin(async { Vec::new() })
    }
}
