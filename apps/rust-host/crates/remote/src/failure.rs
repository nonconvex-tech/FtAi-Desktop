//! 失败的分类：同一套类别决定要不要上报、能不能用旧数据顶上、界面给哪几个操作。类型由 ts-rs 生成到 `packages/shared/errors/`，
//! 主进程与界面用的是同一份。
//!
//! 产生失败的地方只标类别与后续操作（[`RemoteError::classified`]）；补全诊断与上报只在边界做一次（[`RemoteError::at_boundary`]：
//! 协议分发处，以及不经协议的后台流程的出口），内层不重复上报。线上格式仍是 `{ code, message, details }`，这几项放在 `details` 里。

use std::collections::HashSet;
use std::sync::LazyLock;

use parking_lot::Mutex;
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use ts_rs::TS;

use crate::RemoteError;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum ErrorCategory {
    UserCancelled,
    Offline,
    Timeout,
    /// 对方的证书没通过系统信任库。
    TlsUntrusted,
    /// 服务端出错、拒绝了请求，或者响应不是约定的形状。
    Server,
    /// 服务端明确不认当前登录。只有它表示要重新登录。
    AuthRejected,
    /// 系统提供的能力用不了（如凭据库、进程创建被拦）。
    OsUnavailable,
    Storage,
    /// 签名、校验和或来源不对。必须拒绝，不能降级。
    SecurityViolation,
    Incompatible,
    /// 宿主自己的问题。
    Engine,
    /// 原因未能确定。界面照实说，不列猜测。
    Unknown,
}

/// 界面只能给出这些后续操作。没有「打开某个系统工具」一类的值：恢复不了的故障不交给用户去排查。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum UserAction {
    Retry,
    SignIn,
    WaitOrAbort,
    ContinueInMemory,
    CheckUpdate,
    ExportDiagnostics,
    SendFeedback,
    RestartApp,
}

/// 可展开的诊断区里显示的，也随上报带走；`cause` 已去掉个人信息（[`redact`]）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct Diagnostic {
    pub operation: String,
    #[ts(optional)]
    pub os_status: Option<i32>,
    #[ts(optional)]
    pub http_status: Option<u16>,
    #[ts(optional)]
    pub cause: Option<String>,
    /// 用户反馈时对得上日志与上报的一条。
    pub trace_id: String,
}

/// 分了类的失败。`code` 是稳定错误码，写成 `<域>/<原因>`，按真实根因区分。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct AppError {
    pub category: ErrorCategory,
    pub code: String,
    pub user_action: Vec<UserAction>,
    pub diagnostic: Diagnostic,
}

/// 什么时候上报。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Reporting {
    Never,
    /// 生命线（安装更新、启动、登录与凭据、退出重开）上的都报，其余抽样。
    LifelineOrSampled,
    Always,
}

impl ErrorCategory {
    pub fn reporting(self) -> Reporting {
        match self {
            // 用户自己取消、断网与登录失效都是正常结论
            Self::UserCancelled | Self::Offline | Self::AuthRejected => Reporting::Never,
            Self::Timeout | Self::Server => Reporting::LifelineOrSampled,
            Self::TlsUntrusted
            | Self::OsUnavailable
            | Self::Storage
            | Self::SecurityViolation
            | Self::Incompatible
            | Self::Engine
            | Self::Unknown => Reporting::Always,
        }
    }

    /// 能不能用最近一次有效的数据顶上。登录被拒与安全校验失败不能，否则等于绕过了校验。
    pub fn may_degrade(self) -> bool {
        !matches!(self, Self::AuthRejected | Self::SecurityViolation)
    }
}

/// 非生命线的超时与服务端错误每几次报一次。
const SAMPLE_ONE_IN: u32 = 10;

/// 生命线上的错误码所在的域。
const LIFELINE: [&str; 3] = ["ftai-account/", "credentials/", "storage/"];

impl RemoteError {
    /// 标上类别与界面可以给出的操作。
    pub fn classified(self, category: ErrorCategory, actions: &[UserAction]) -> RemoteError {
        self.merged(json!({ "category": category, "userAction": actions }))
    }

    /// 服务端应答的状态码。
    pub fn http_status(self, status: u16) -> RemoteError {
        self.diagnosed(json!({ "httpStatus": status }))
    }

    /// 底层给的原因。
    pub fn caused_by(self, cause: impl std::fmt::Display) -> RemoteError {
        self.diagnosed(json!({ "cause": redact(&cause.to_string()) }))
    }

    pub fn category(&self) -> Option<ErrorCategory> {
        let category = self.details.as_ref()?.get("category")?;
        ErrorCategory::deserialize(category).ok()
    }

    /// 失败离开宿主的地方调用：分了类的补全诊断，再按类别上报。`operation` 是出错的操作，如协议的方法名。
    pub fn at_boundary(self, operation: &str) -> RemoteError {
        let Some(category) = self.category() else {
            if self.code == "internal" {
                tracing::error!(method = operation, "{}", self.message);
            }
            return self;
        };
        let trace_id = format!("{:016x}", getrandom::u64().unwrap_or_default());
        let error = self.diagnosed(json!({ "operation": operation, "traceId": trace_id }));
        let cause = error.details.as_ref().and_then(|details| {
            let cause = details.pointer("/diagnostic/cause")?.as_str()?;
            Some(cause.to_owned())
        });
        let text = cause.unwrap_or_else(|| redact(&error.message));
        let code = error.code.as_str();
        if reports(category, code) && first_time(operation, code, category) {
            tracing::error!(
                method = operation,
                code,
                ?category,
                trace_id,
                "{code}: {text}"
            );
        } else {
            tracing::info!(
                method = operation,
                code,
                ?category,
                trace_id,
                "{code}: {text}"
            );
        }
        error
    }

    fn diagnosed(self, fields: Value) -> RemoteError {
        self.merged(json!({ "diagnostic": fields }))
    }

    /// 并进 `details`，已有的其他字段不动。
    fn merged(mut self, fields: Value) -> RemoteError {
        fn merge(into: &mut Value, from: Value) {
            match (into, from) {
                (Value::Object(into), Value::Object(from)) => {
                    for (key, value) in from {
                        merge(into.entry(key).or_insert(Value::Null), value);
                    }
                }
                (into, from) => *into = from,
            }
        }
        merge(self.details.get_or_insert_with(|| json!({})), fields);
        self
    }
}

fn reports(category: ErrorCategory, code: &str) -> bool {
    match category.reporting() {
        Reporting::Never => false,
        Reporting::Always => true,
        Reporting::LifelineOrSampled => {
            LIFELINE.iter().any(|domain| code.starts_with(domain))
                || getrandom::u32().is_ok_and(|random| random % SAMPLE_ONE_IN == 0)
        }
    }
}

/// 同一操作的同一种失败每次运行只报一次：定时重试的操作不会把同一件事报上千遍。日志照记。
fn first_time(operation: &str, code: &str, category: ErrorCategory) -> bool {
    static SEEN: LazyLock<Mutex<HashSet<(String, String, ErrorCategory)>>> =
        LazyLock::new(Mutex::default);
    SEEN.lock()
        .insert((operation.to_owned(), code.to_owned(), category))
}

/// 去掉用户目录、网址里的账号与参数、令牌和邮箱，留下能定位问题的部分。与 `packages/shared/errors/redact.ts` 同一套规则，
/// 两边共用 `redaction-cases.json` 里的样例。
pub fn redact(text: &str) -> String {
    static RULES: LazyLock<Vec<(Regex, &str)>> = LazyLock::new(|| {
        [
            (
                r#"(https?|wss?)://(?:[^/\s"'?#]*@)?([^\s"'?#]*)(?:[?#][^\s"')]*)?"#,
                "${1}://${2}",
            ),
            (r#"(?i)\b[a-z]:\\+users\\+[^\\/"':]+"#, "~"),
            (r#"/(?:Users|home)/[^\\/\s"':]+"#, "~"),
            (
                r#"(?i)([a-z0-9_-]*(?:token|secret|password|cookie|authorization|api[_-]?key))(["']?\s*[:=]\s*["']?)(?:bearer\s+)?[^\s"',;&]+"#,
                "${1}${2}[redacted]",
            ),
            (
                r"(?i)\bbearer\s+[a-z0-9_.~+/=-]+",
                "Bearer [redacted]",
            ),
            (
                r"\b(?:eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_.-]+|sk-[A-Za-z0-9_-]{8,}|[A-Za-z0-9_-]{40,})",
                "[redacted]",
            ),
            (
                r"[A-Za-z0-9_.+-]+@[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*\.[A-Za-z]{2,}",
                "[email]",
            ),
        ]
        .map(|(pattern, to)| (Regex::new(pattern).expect("a valid pattern"), to))
        .into()
    });
    RULES.iter().fold(text.to_owned(), |text, (rule, to)| {
        rule.replace_all(&text, *to).into_owned()
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn personal_information_is_removed() {
        #[derive(Deserialize)]
        struct Case {
            text: String,
            redacted: String,
        }
        let cases: Vec<Case> = serde_json::from_str(include_str!(
            "../../../../../packages/shared/errors/redaction-cases.json"
        ))
        .unwrap();
        for case in cases {
            assert_eq!(redact(&case.text), case.redacted);
        }
    }

    /// 离开边界时是完整的 [`AppError`]，原有的参数还在；没分类的原样通过。
    #[test]
    fn the_boundary_completes_a_classified_error() {
        let error = RemoteError::new("ftai-account/rejected", "HTTP 503")
            .with_details(json!({ "message": "busy" }))
            .classified(ErrorCategory::Server, &[UserAction::Retry])
            .http_status(503)
            .caused_by("GET https://example.com/me?token=1")
            .at_boundary("account.me");
        let mut details = error.details.clone().unwrap();
        assert_eq!(details["message"], "busy");
        details["code"] = json!(error.code);
        let complete: AppError = serde_json::from_value(details).unwrap();
        assert_eq!(complete.category, ErrorCategory::Server);
        assert_eq!(complete.user_action, [UserAction::Retry]);
        assert_eq!(complete.diagnostic.operation, "account.me");
        assert_eq!(complete.diagnostic.http_status, Some(503));
        assert_eq!(
            complete.diagnostic.cause.as_deref(),
            Some("GET https://example.com/me")
        );

        let plain = RemoteError::new("git/not-a-repository", "no");
        assert_eq!(plain.clone().at_boundary("git.status"), plain);
    }

    #[test]
    fn the_policy_matches_the_shared_table() {
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct Policy {
            reporting: Reporting,
            may_degrade: bool,
        }
        let table: Vec<(ErrorCategory, Policy)> =
            serde_json::from_str::<std::collections::HashMap<_, _>>(include_str!(
                "../../../../../packages/shared/errors/policy-cases.json"
            ))
            .unwrap()
            .into_iter()
            .collect();
        for (category, policy) in table {
            assert_eq!(category.reporting(), policy.reporting, "{category:?}");
            assert_eq!(category.may_degrade(), policy.may_degrade, "{category:?}");
        }
        assert!(reports(ErrorCategory::Timeout, "ftai-account/unreachable"));
    }

    #[test]
    fn the_same_failure_is_reported_once_per_run() {
        let operation = "failure.tests.once";
        assert!(first_time(operation, "a/b", ErrorCategory::Storage));
        assert!(!first_time(operation, "a/b", ErrorCategory::Storage));
        assert!(first_time(operation, "a/c", ErrorCategory::Storage));
    }
}
