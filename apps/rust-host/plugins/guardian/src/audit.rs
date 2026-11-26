//! 审查审计（照 0.12 的 audit.ts）：每次审查在 `$FTAI_HOME/audit/guardian-approvals.jsonl` 追加一行，字段与旧版
//! （release/0.11 的 guardian/audit.rs）的 version 1 一致，供事后核对自动审批放行或拦下了什么。0.12 的 Guardian 与反馈插件
//! 读写同一个文件。
//!
//! - 只记结论与脱敏后的操作，不记审查理由与对话：理由可能复述对话里的敏感内容。
//! - 目录 0700、文件 0600，已有的也在追加前收紧；Windows 上不改权限，按系统默认。
//! - 同一进程里的写入排队执行，并发的审查不会写出交错的行；写失败只记日志，不影响审查结论。两个宿主各追加整行
//!   （`O_APPEND` 的单次写），不加跨进程锁。

use std::io::Write;
use std::path::{Path, PathBuf};

use serde_json::{Value, json};

use crate::prompt::PlannedAction;
use crate::redaction::redact_json;
use crate::review::ReviewOutcome;

/// 送审的是哪次调用。
#[derive(Debug, Clone)]
pub struct ReviewedAction {
    pub session_id: String,
    /// 发起这次调用的那一轮的序号。
    pub turn: u64,
    pub review_id: String,
    pub call_id: String,
    pub action: PlannedAction,
}

/// 一次审查的审计记录。结论与原因的取值照旧版：没有模型结论（失败、超时、取消）时不写风险、授权与模型结论。
pub fn audit_record(
    reviewed: &ReviewedAction,
    outcome: &ReviewOutcome,
    created_at: jiff::Timestamp,
) -> Value {
    let mut record = json!({
        "version": 1,
        "created_at": created_at.strftime("%Y-%m-%dT%H:%M:%S%.3fZ").to_string(),
        "thread_id": reviewed.session_id,
        "turn_id": reviewed.turn.to_string(),
        "review_id": reviewed.review_id,
        "target_item_id": reviewed.call_id,
        // 子 Agent 不送审，只有主会话的回合
        "request_source": "main_turn",
        "action": redact_json(&reviewed.action.to_json()),
    });
    let (decision, reasons): (&str, &[&str]) = match outcome {
        ReviewOutcome::Assessed(assessment) => {
            record["risk_level"] = assessment.risk_level.clone().into();
            record["user_authorization"] = assessment.user_authorization.clone().into();
            record["model_outcome"] = assessment.outcome.clone().into();
            if assessment.allows() {
                ("auto_approved", &[])
            } else {
                ("denied", &["model_denied"])
            }
        }
        ReviewOutcome::Failed(_) | ReviewOutcome::NotConfigured => ("denied", &["review_failed"]),
        ReviewOutcome::Timeout => ("timed_out", &["review_timed_out"]),
        ReviewOutcome::Cancelled => ("aborted", &["review_cancelled"]),
    };
    record["effective_decision"] = decision.into();
    record["policy_reasons"] = reasons.into();
    record
}

pub struct AuditLog {
    file: PathBuf,
    /// 同一进程里的写入排队。
    queue: tokio::sync::Mutex<()>,
}

impl AuditLog {
    pub fn new(file: PathBuf) -> AuditLog {
        AuditLog {
            file,
            queue: tokio::sync::Mutex::new(()),
        }
    }

    /// 追加一行；排在之前的写入之后，不报错。
    pub async fn append(&self, record: Value) {
        let _queued = self.queue.lock().await;
        let file = self.file.clone();
        let line = format!("{record}\n");
        let written = tokio::task::spawn_blocking(move || write(&file, line.as_bytes()))
            .await
            .map_err(std::io::Error::other)
            .and_then(|result| result);
        if let Err(error) = written {
            tracing::warn!(
                "guardian: could not append the audit record {}: {error}",
                record["review_id"].as_str().unwrap_or_default()
            );
        }
    }
}

fn write(file: &Path, line: &[u8]) -> std::io::Result<()> {
    let dir = file.parent().unwrap_or(Path::new("."));
    std::fs::create_dir_all(dir)?;
    let mut options = std::fs::OpenOptions::new();
    options.create(true).append(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
        // 新建的与已有的目录、文件都收紧
        std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o700))?;
        options.mode(0o600);
        let mut handle = options.open(file)?;
        handle.set_permissions(std::fs::Permissions::from_mode(0o600))?;
        return handle.write_all(line);
    }
    #[cfg(not(unix))]
    options.open(file)?.write_all(line)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::prompt::Assessment;

    // 用例移植自 0.12 的 audit.test.ts

    fn reviewed() -> ReviewedAction {
        ReviewedAction {
            session_id: "session-1".into(),
            turn: 3,
            review_id: "review-1".into(),
            call_id: "call-1".into(),
            action: PlannedAction {
                tool: "bash".into(),
                cwd: None,
                arguments: json!({ "command": "upload --token sk-testvalue1234567890" }),
                current_sandbox_mode: "workspace-write".into(),
                sandbox_permissions: Some("danger-full-access".into()),
                agent_justification_untrusted: None,
            },
        }
    }

    fn at() -> jiff::Timestamp {
        "2026-10-15T08:00:00.123Z".parse().unwrap()
    }

    fn assessed(outcome: &str) -> ReviewOutcome {
        ReviewOutcome::Assessed(Assessment {
            risk_level: "high".into(),
            user_authorization: "low".into(),
            outcome: outcome.into(),
            rationale: "Sends a token to an unknown host.".into(),
        })
    }

    #[test]
    fn decisions_and_reasons_follow_the_old_guardian() {
        let record = audit_record(&reviewed(), &assessed("allow"), at());
        for (key, value) in [
            ("version", json!(1)),
            ("created_at", json!("2026-10-15T08:00:00.123Z")),
            ("thread_id", json!("session-1")),
            ("turn_id", json!("3")),
            ("review_id", json!("review-1")),
            ("target_item_id", json!("call-1")),
            ("request_source", json!("main_turn")),
            ("risk_level", json!("high")),
            ("user_authorization", json!("low")),
            ("model_outcome", json!("allow")),
            ("effective_decision", json!("auto_approved")),
            ("policy_reasons", json!([])),
        ] {
            assert_eq!(record[key], value, "{key}");
        }
        let denied = audit_record(&reviewed(), &assessed("deny"), at());
        assert_eq!(denied["effective_decision"], "denied");
        assert_eq!(denied["policy_reasons"], json!(["model_denied"]));
        for (outcome, decision, reason) in [
            (
                ReviewOutcome::Failed("HTTP_500".into()),
                "denied",
                "review_failed",
            ),
            (ReviewOutcome::NotConfigured, "denied", "review_failed"),
            (ReviewOutcome::Timeout, "timed_out", "review_timed_out"),
            (ReviewOutcome::Cancelled, "aborted", "review_cancelled"),
        ] {
            let record = audit_record(&reviewed(), &outcome, at());
            assert_eq!(record["effective_decision"], decision);
            assert_eq!(record["policy_reasons"], json!([reason]));
            assert!(record.get("risk_level").is_none() && record.get("model_outcome").is_none());
        }
    }

    #[test]
    fn records_the_redacted_action_but_not_the_rationale() {
        let line = audit_record(&reviewed(), &assessed("deny"), at()).to_string();
        assert!(line.contains("[REDACTED]"));
        assert!(!line.contains("sk-testvalue1234567890"));
        assert!(!line.contains("rationale") && !line.contains("unknown host"));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn one_line_each_with_tight_permissions() {
        use std::os::unix::fs::PermissionsExt;
        let temp = tempfile::tempdir().unwrap();
        let file = temp.path().join("audit").join("guardian-approvals.jsonl");
        let log = AuditLog::new(file.clone());
        log.append(audit_record(&reviewed(), &assessed("allow"), at()))
            .await;
        std::fs::set_permissions(&file, std::fs::Permissions::from_mode(0o644)).unwrap();
        let mut second = reviewed();
        second.review_id = "review-2".into();
        log.append(audit_record(&second, &assessed("deny"), at()))
            .await;
        let ids: Vec<String> = std::fs::read_to_string(&file)
            .unwrap()
            .lines()
            .map(|line| {
                serde_json::from_str::<Value>(line).unwrap()["review_id"]
                    .as_str()
                    .unwrap()
                    .to_owned()
            })
            .collect();
        assert_eq!(ids, ["review-1", "review-2"]);
        let mode = |path: &Path| std::fs::metadata(path).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode(&temp.path().join("audit")), 0o700);
        assert_eq!(mode(&file), 0o600);
    }

    #[tokio::test]
    async fn concurrent_appends_keep_whole_lines() {
        let temp = tempfile::tempdir().unwrap();
        let file = temp.path().join("guardian-approvals.jsonl");
        let log = AuditLog::new(file.clone());
        let appends = (0..20).map(|index| {
            let mut action = reviewed();
            action.review_id = format!("review-{index}");
            log.append(audit_record(&action, &assessed("allow"), at()))
        });
        futures::future::join_all(appends).await;
        let ids: Vec<String> = std::fs::read_to_string(&file)
            .unwrap()
            .lines()
            .map(|line| {
                serde_json::from_str::<Value>(line).unwrap()["review_id"]
                    .as_str()
                    .unwrap()
                    .to_owned()
            })
            .collect();
        let expected: Vec<String> = (0..20).map(|index| format!("review-{index}")).collect();
        assert_eq!(ids, expected);
    }

    #[tokio::test]
    async fn failed_writes_do_not_stop_later_ones() {
        let temp = tempfile::tempdir().unwrap();
        let blocker = temp.path().join("not-a-dir");
        std::fs::write(&blocker, "").unwrap();
        let file = blocker.join("guardian-approvals.jsonl");
        let log = AuditLog::new(file.clone());
        log.append(audit_record(&reviewed(), &assessed("allow"), at()))
            .await;
        std::fs::remove_file(&blocker).unwrap();
        let mut second = reviewed();
        second.review_id = "review-2".into();
        log.append(audit_record(&second, &assessed("allow"), at()))
            .await;
        assert!(
            std::fs::read_to_string(&file)
                .unwrap()
                .contains("\"review_id\":\"review-2\"")
        );
    }
}
