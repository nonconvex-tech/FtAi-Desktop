//! 文件工具的执行前围栏（0.12 FtAi sandbox 插件的 fence.ts）。读写与搜索工具在宿主进程里执行，不经过命令沙箱；写入围栏只管
//! 写入范围，读取一律放行，也不认识保护目录。所以 [`super::scope`] 的两条规则在执行前按工具参数再判一次，越界的调用直接拒绝
//! 并告诉模型怎么申请。
//!
//! - 两条规则都按这次调用实际生效的模式：参数里带了严格更宽的申请时按申请的模式判（批准之后才会执行）。
//! - 相对路径与工具自己一样按会话当前的工作目录解析；搜索工具不给路径时判当前的工作目录。0.12 按工作区解析、不给路径时不判，
//!   换过目录之后判的不是工具实际碰的位置。
//! - 路径解析失败的交回工具自己报错，这里不拦。
//! - 由轮次作为执行前判定的默认结论的第一步调用（crate::turn）：监听者经下游看到这里的拒绝，「替我审批」不为越界的调用送审，
//!   TS 插件也改不宽。

use std::path::{Path, PathBuf};

use ftai_ext::{PreToolDecision, ToolErrorInfo};
use serde_json::Value;

use super::scope::{self, Homes};
use super::{Policy, denial_marker, is_wider};
use crate::permissions::SandboxMode;

/// 读取类工具读的路径参数。documents_* 是 documents 插件的工具（读写 Office 与 PDF），改写类的也要先读原文件与素材。
fn read_paths(name: &str, args: &Value) -> Option<Vec<String>> {
    Some(match name {
        "read" | "read_image" => single(args, "file_path"),
        "grep" | "glob" => single(args, "path"),
        "documents_read" | "documents_inspect" | "documents_validate" | "documents_update" => {
            single(args, "path")
        }
        "documents_batch" => {
            let mut paths = single(args, "path");
            if let Some(assets) = args.get("assets").and_then(Value::as_array) {
                paths.extend(assets.iter().flat_map(|asset| single(asset, "path")));
            }
            paths
        }
        "documents_convert" => single(args, "source_path"),
        _ => return None,
    })
}

/// 写入类工具写的路径参数。
fn write_paths(name: &str, args: &Value) -> Vec<String> {
    match name {
        "write" | "edit" => single(args, "file_path"),
        "documents_create" | "documents_update" | "documents_batch" => single(args, "path"),
        "documents_convert" => single(args, "destination_path"),
        _ => Vec::new(),
    }
}

/// 非空的字符串参数。
fn single(args: &Value, key: &str) -> Vec<String> {
    args.get(key)
        .and_then(Value::as_str)
        .filter(|path| !path.trim().is_empty())
        .map(|path| vec![path.to_owned()])
        .unwrap_or_default()
}

/// 这次调用实际生效的模式：参数里是严格更宽的申请时按申请的模式。
fn effective_mode(mode: SandboxMode, args: &Value) -> SandboxMode {
    match args.get("sandbox_permissions").and_then(Value::as_str) {
        Some(requested) if is_wider(SandboxMode::parse(requested), mode) => {
            SandboxMode::parse(requested)
        }
        _ => mode,
    }
}

fn denied(reason: String) -> PreToolDecision {
    PreToolDecision::Deny {
        reason,
        info: Some(ToolErrorInfo::new("ftai-sandbox", "FS_SANDBOX_DENIED")),
    }
}

/// 只读时读主目录被拒。怎么改用命令读按平台与会话审批权限说：
/// - 允许审批提权且命令在沙箱里跑时，提示带 `sandbox_permissions` 申请；
/// - 命令不进沙箱（Windows，没有能用的 bwrap 的 Linux）时，可走受命令规则/审批把关的命令工具（若关闭审批则提示无可用审批）；
/// - 沙箱命令环境下关闭审批时，抑制提权重试提示并说明无法提权。
fn read_denied(
    path: &str,
    commands_sandboxed: bool,
    escalation_available: bool,
) -> PreToolDecision {
    let detail = match (commands_sandboxed, escalation_available) {
        (true, true) => {
            "If the task needs this file, read it with a shell command using sandbox_permissions \"workspace-write\" and a justification; the command runs only after approval under this session's approval mode."
        }
        (true, false) => "Sandbox escalation is unavailable in this session.",
        (false, true) => "If the task needs this file, read it with a shell command instead.",
        (false, false) => {
            "Approval is turned off in this session, so only an allowlisted shell command can read it; otherwise it cannot be accessed here."
        }
    };
    denied(format!(
        "{}\nCannot read \"{path}\": under read-only, the user's home directory outside the workspace is not readable. {detail}",
        denial_marker(SandboxMode::ReadOnly)
    ))
}

/// 写入保护目录被拒：允许提权时指引按 `danger-full-access` 重试；关闭审批时抑制重试并说明无法提权。
fn protected_denied(path: &str, escalation_available: bool) -> PreToolDecision {
    let tail = if escalation_available {
        "If the change is required, retry once with sandbox_permissions \"danger-full-access\" and a justification."
    } else {
        "Sandbox escalation is unavailable in this session."
    };
    denied(format!(
        "{}\nCannot write \"{path}\": the workspace's .git, .agents and .ftai stay read-only under workspace-write. {tail}",
        denial_marker(SandboxMode::WorkspaceWrite)
    ))
}

/// 判定一次工具调用是否越过两条规则（默认按允许提权处理）。
#[cfg(test)]
pub(crate) async fn decision(
    name: &str,
    arguments: &str,
    policy: &Policy,
    cwd: &Path,
    homes: &Homes,
) -> Option<PreToolDecision> {
    decision_for(name, arguments, policy, cwd, homes, true).await
}

/// 判定一次工具调用是否越过两条规则：只读时读的路径不能在主目录里工作区以外，工作区可写时写的路径不能在保护目录里。
/// 越界时返回拒绝，不涉及或放行时为 None。`cwd` 是工具执行时用的工作目录，`escalation_available` 决定是否输出提权重试指引。
pub(crate) async fn decision_for(
    name: &str,
    arguments: &str,
    policy: &Policy,
    cwd: &Path,
    homes: &Homes,
    escalation_available: bool,
) -> Option<PreToolDecision> {
    let args = crate::args::parse(arguments);
    if !args.is_object() {
        return None;
    }
    let mode = effective_mode(policy.mode, &args);
    let checked = match mode {
        SandboxMode::ReadOnly => read_paths(name, &args).map(|mut paths| {
            // 搜索工具不给路径时搜当前的工作目录
            if paths.is_empty() && matches!(name, "grep" | "glob") {
                paths.push(cwd.to_string_lossy().into_owned());
            }
            paths
        }),
        SandboxMode::WorkspaceWrite => Some(write_paths(name, &args)),
        SandboxMode::DangerFullAccess => None,
    }
    .filter(|paths| !paths.is_empty())?;
    let mut targets = Vec::with_capacity(checked.len());
    for raw in checked {
        if let Ok(target) = crate::fs::resolve_in(&raw, cwd).await {
            targets.push((raw, PathBuf::from(target.target_key)));
        }
    }
    let (root, homes) = (policy.workspace_root.clone(), homes.clone());
    // 规范化与读 `.git` 是文件系统调用
    tokio::task::spawn_blocking(move || match mode {
        SandboxMode::ReadOnly => {
            let scope = scope::read_scope(&root, &homes)?;
            targets
                .iter()
                .find(|(_, target)| !scope::can_read(target, &scope))
                .map(|(raw, _)| read_denied(raw, super::commands_sandboxed(), escalation_available))
        }
        _ => {
            let protected = scope::protected_paths(&root);
            targets
                .iter()
                .find(|(_, target)| protected.iter().any(|path| scope::is_under(target, path)))
                .map(|(raw, _)| protected_denied(raw, escalation_available))
        }
    })
    .await
    .ok()
    .flatten()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::sandbox::canonical_path;

    fn reason(decision: Option<PreToolDecision>) -> Option<String> {
        decision.map(|decision| match decision {
            PreToolDecision::Deny { reason, info } => {
                assert_eq!(
                    info,
                    Some(ToolErrorInfo::new("ftai-sandbox", "FS_SANDBOX_DENIED"))
                );
                reason
            }
            other => panic!("unexpected {other:?}"),
        })
    }

    /// 怎么改用命令读按平台与会话是否允许审批提权区分：命令在沙箱里跑且可审批时带提权参数；关闭审批时抑制重试提示；
    /// 命令不进沙箱（Windows）时不提提权参数。
    #[test]
    fn read_denials_point_to_commands_as_the_platform_runs_them() {
        assert_eq!(
            reason(Some(read_denied("../secret.txt", true, true))).unwrap(),
            "[sandbox: operation denied under read-only mode]\nCannot read \"../secret.txt\": under read-only, the user's home directory outside the workspace is not readable. If the task needs this file, read it with a shell command using sandbox_permissions \"workspace-write\" and a justification; the command runs only after approval under this session's approval mode."
        );
        assert_eq!(
            reason(Some(read_denied("../secret.txt", true, false))).unwrap(),
            "[sandbox: operation denied under read-only mode]\nCannot read \"../secret.txt\": under read-only, the user's home directory outside the workspace is not readable. Sandbox escalation is unavailable in this session."
        );
        assert_eq!(
            reason(Some(read_denied("../secret.txt", false, true))).unwrap(),
            "[sandbox: operation denied under read-only mode]\nCannot read \"../secret.txt\": under read-only, the user's home directory outside the workspace is not readable. If the task needs this file, read it with a shell command instead."
        );
        assert_eq!(
            reason(Some(read_denied("../secret.txt", false, false))).unwrap(),
            "[sandbox: operation denied under read-only mode]\nCannot read \"../secret.txt\": under read-only, the user's home directory outside the workspace is not readable. Approval is turned off in this session, so only an allowlisted shell command can read it; otherwise it cannot be accessed here."
        );
        assert_eq!(
            reason(Some(protected_denied(".git/config", false))).unwrap(),
            "[sandbox: operation denied under workspace-write mode]\nCannot write \".git/config\": the workspace's .git, .agents and .ftai stay read-only under workspace-write. Sandbox escalation is unavailable in this session."
        );
    }

    #[tokio::test]
    async fn read_only_fences_reads_in_the_home_outside_the_workspace() {
        let home = tempfile::tempdir().unwrap();
        let home_path = canonical_path(home.path());
        let workspace = home_path.join("work");
        std::fs::create_dir_all(&workspace).unwrap();
        std::fs::write(home_path.join("secret.txt"), "x").unwrap();
        let homes = Homes::new(home_path.clone(), vec![home_path.join(".ftai")]);
        let policy = Policy {
            mode: SandboxMode::ReadOnly,
            workspace_root: workspace.clone(),
        };
        let check = |name: &'static str, args: String, cwd: PathBuf| {
            let (policy, homes) = (policy.clone(), homes.clone());
            async move { reason(decision(name, &args, &policy, &cwd, &homes).await) }
        };
        assert_eq!(
            check(
                "read",
                r#"{"file_path":"../secret.txt"}"#.into(),
                workspace.clone()
            )
            .await,
            reason(Some(read_denied(
                "../secret.txt",
                crate::sandbox::commands_sandboxed(),
                true
            )))
        );
        assert_eq!(
            check(
                "read",
                r#"{"file_path":"src/a.rs"}"#.into(),
                workspace.clone()
            )
            .await,
            None
        );
        // 带着严格更宽的申请时按申请的模式判
        assert_eq!(
            check(
                "read",
                r#"{"file_path":"../secret.txt","sandbox_permissions":"workspace-write"}"#.into(),
                workspace.clone()
            )
            .await,
            None
        );
        // 搜索工具不给路径时判当前的工作目录
        assert!(
            check("grep", r#"{"pattern":"x"}"#.into(), home_path.clone())
                .await
                .is_some()
        );
        assert_eq!(
            check("grep", r#"{"pattern":"x"}"#.into(), workspace.clone()).await,
            None
        );
        // 写入类的不在只读时判（写入围栏会拒绝）；不认识的工具不判
        assert_eq!(
            check(
                "write",
                r#"{"file_path":"../secret.txt","content":""}"#.into(),
                workspace.clone()
            )
            .await,
            None
        );
        assert_eq!(
            check("bash", r#"{"command":"cat ~/x"}"#.into(), workspace.clone()).await,
            None
        );
    }

    #[tokio::test]
    async fn workspace_write_keeps_metadata_read_only() {
        let workspace = tempfile::tempdir().unwrap();
        let root = canonical_path(workspace.path());
        let homes = Homes::default();
        let policy = Policy {
            mode: SandboxMode::WorkspaceWrite,
            workspace_root: root.clone(),
        };
        let check = |name: &'static str, args: &'static str| {
            let (policy, homes, root) = (policy.clone(), homes.clone(), root.clone());
            async move { reason(decision(name, args, &policy, &root, &homes).await) }
        };
        assert_eq!(
            check("write", r#"{"file_path":".git/config","content":""}"#).await,
            Some("[sandbox: operation denied under workspace-write mode]\nCannot write \".git/config\": the workspace's .git, .agents and .ftai stay read-only under workspace-write. If the change is required, retry once with sandbox_permissions \"danger-full-access\" and a justification.".into())
        );
        assert!(
            check(
                "edit",
                r#"{"file_path":".ftai/x","old_string":"a","new_string":"b"}"#
            )
            .await
            .is_some()
        );
        assert_eq!(
            check("write", r#"{"file_path":"src/.github","content":""}"#).await,
            None
        );
        // 申请完全访问时不判
        assert_eq!(
            check(
                "write",
                r#"{"file_path":".git/config","content":"","sandbox_permissions":"danger-full-access","justification":"j"}"#
            )
            .await,
            None
        );
        // 读不在可写时判
        assert_eq!(check("read", r#"{"file_path":".git/config"}"#).await, None);
    }
}
