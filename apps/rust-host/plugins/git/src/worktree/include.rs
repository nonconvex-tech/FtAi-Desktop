//! 按项目根的 `.worktreeinclude`（gitignore 语法）把被 git 忽略的本地配置（如 `.env`）复制进 worktree，
//! 并自动复制所有被忽略的 `AGENTS.override.md` 与 `FtAi.override.md`。照 0.12 的 `worktree/include.ts`
//! （移植自 0.11 的 `copy_worktree_include_files`）。
//!
//! `.worktreeinclude` 只声明候选，再与 git 的标准忽略规则取交集：普通的未跟踪文件不从这里走，归「带上本地改动」。
//! 尽力而为：符号链接与已存在的目标跳过，单个文件失败只记进结果，不影响其余文件，也不回滚已建好的 worktree。
//! 已存在的目标一律跳过，所以重试只补上缺的文件。

use std::collections::BTreeSet;
use std::io;
use std::path::Path;

use crate::parse::nul_separated;
use crate::runner::{GitOutput, RunOptions};
use crate::types::{WorktreeCopyFailure, WorktreeCopyFailureKind};
use crate::worktree::fs::{
    DirectoryChain, ensure_directory_chain, file_error_text, is_file, is_plain_relative, lstat,
    short_hash,
};
use crate::worktree::git::git_with;
use crate::worktree::local_state::utf8_path;

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct IncludeCopyReport {
    pub copied_paths: Vec<String>,
    pub failures: Vec<WorktreeCopyFailure>,
}

/// 复制一个候选的结果：复制了、跳过了（不算失败），或失败原因。
enum Candidate {
    Copied,
    Skipped,
    Failed(String),
}

fn git_failure(output: &GitOutput) -> String {
    let stderr = output.stderr_text();
    let stdout = output.stdout_text();
    match (stderr.trim(), stdout.trim()) {
        ("", "") => "git command failed".to_owned(),
        ("", stdout) => stdout.to_owned(),
        (stderr, _) => stderr.to_owned(),
    }
}

fn scan_failure(detail: String) -> WorktreeCopyFailure {
    WorktreeCopyFailure {
        kind: WorktreeCopyFailureKind::Scan,
        path: None,
        detail,
    }
}

pub fn copy_include_files(repo: &Path, worktree: &Path) -> IncludeCopyReport {
    let mut failures = Vec::new();
    let mut candidates = BTreeSet::new();
    // 路径原样保留，文件名里合法的首尾空格不 trim
    let mut add_candidates =
        |bytes: &[u8], source: &str, failures: &mut Vec<WorktreeCopyFailure>| {
            for raw in nul_separated(bytes) {
                match utf8_path(raw) {
                    // git 不进入嵌套仓库（含 `.git` 的目录，如项目里的其他 worktree），pathspec 可能命中其内部时
                    // 把整个目录列成一项、以 `/` 结尾。那是另一个仓库的内容，不是本仓库的被忽略文件，跳过
                    Ok(path) if path.ends_with('/') => {}
                    Ok(path) => {
                        candidates.insert(path);
                    }
                    Err(error) => {
                        failures.push(scan_failure(format!("decode {source} path: {error}")))
                    }
                }
            }
        };

    let include_file = repo.join(".worktreeinclude");
    if is_file(&include_file) {
        let mut exclude_from = std::ffi::OsString::from("--exclude-from=");
        exclude_from.push(&include_file);
        let matched = git_with(
            repo,
            [
                "ls-files".as_ref(),
                "--others".as_ref(),
                "--ignored".as_ref(),
                "-z".as_ref(),
                exclude_from.as_os_str(),
                "--".as_ref(),
            ] as [&std::ffi::OsStr; 6],
            &RunOptions::default(),
        );
        if !matched.succeeded() {
            failures.push(scan_failure(format!(
                "scan .worktreeinclude candidates: {}",
                git_failure(&matched)
            )));
        } else if !matched.stdout.is_empty() {
            // 上一步只表示「命中 include 规则」；再经 check-ignore 过滤，保证复制的确实是被标准规则忽略的文件。
            // check-ignore 不接受字面 pathspec（GIT_LITERAL_PATHSPECS），这里关掉；路径从 stdin 读入，本就不当 pathspec 解析
            let ignored = git_with(
                repo,
                ["check-ignore", "--no-index", "--stdin", "-z"],
                &RunOptions {
                    input: Some(matched.stdout.clone()),
                    pathspec_magic: true,
                    ..RunOptions::default()
                },
            );
            // check-ignore 一个都没命中时以 1 退出，不是扫描失败
            if ignored.succeeded() {
                add_candidates(&ignored.stdout, ".worktreeinclude", &mut failures);
            } else if ignored.exit_code != 1 {
                failures.push(scan_failure(format!(
                    "filter .worktreeinclude candidates: {}",
                    git_failure(&ignored)
                )));
            }
        }
    }

    // 本地的 Agent 说明覆盖文件不需要写进 .worktreeinclude；根目录与任意深度都找，仍只限被忽略的未跟踪文件
    let overrides = git_with(
        repo,
        [
            "ls-files",
            "--others",
            "--ignored",
            "--exclude-standard",
            "-z",
            "--",
            "AGENTS.override.md",
            "FtAi.override.md",
            ":(glob)**/AGENTS.override.md",
            ":(glob)**/FtAi.override.md",
        ],
        &RunOptions {
            pathspec_magic: true,
            ..RunOptions::default()
        },
    );
    if overrides.succeeded() {
        add_candidates(&overrides.stdout, "automatic override", &mut failures);
    } else {
        failures.push(scan_failure(format!(
            "scan automatic override files: {}",
            git_failure(&overrides)
        )));
    }

    // BTreeSet 按字节序，与 0.12 的 `[...].sort()`（按 UTF-16 码元）在 BMP 内一致
    let mut copied_paths = Vec::new();
    for path in candidates {
        match copy_candidate(repo, worktree, &path) {
            Ok(Candidate::Copied) => copied_paths.push(path),
            Ok(Candidate::Skipped) => {}
            Ok(Candidate::Failed(detail)) => failures.push(WorktreeCopyFailure {
                kind: WorktreeCopyFailureKind::File,
                path: Some(path),
                detail,
            }),
            Err(error) => failures.push(WorktreeCopyFailure {
                kind: WorktreeCopyFailureKind::File,
                path: Some(path),
                detail: file_error_text(&error),
            }),
        }
    }
    IncludeCopyReport {
        copied_paths,
        failures,
    }
}

fn copy_candidate(repo: &Path, worktree: &Path, path: &str) -> io::Result<Candidate> {
    if !is_plain_relative(path) {
        return Ok(Candidate::Failed(format!("unsafe path: {path}")));
    }

    // 源路径逐级检查：任何一级是符号链接就跳过，不经它读到仓库外的内容
    let parts: Vec<&str> = path.split(['/', '\\']).collect();
    let mut source = repo.to_path_buf();
    for (index, part) in parts.iter().enumerate() {
        source.push(part);
        // 读不了时报错，按这个文件复制失败记下
        let info = std::fs::symlink_metadata(&source)?;
        if info.file_type().is_symlink() {
            return Ok(Candidate::Skipped);
        }
        let last = index == parts.len() - 1;
        if if last {
            !info.is_file()
        } else {
            !info.is_dir()
        } {
            return Ok(Candidate::Skipped);
        }
    }

    // 目标父目录逐级建出，遇到符号链接或文件就跳过，不写到 worktree 之外
    let parent: std::path::PathBuf = parts[..parts.len() - 1].iter().collect();
    if ensure_directory_chain(worktree, &parent)? != DirectoryChain::Ready {
        return Ok(Candidate::Skipped);
    }
    let target = worktree.join(path);
    if lstat(&target).is_some() {
        return Ok(Candidate::Skipped);
    }

    // 先复制到同目录的临时文件，再以硬链接落到目标（目标已存在时失败而不覆盖），不会留下写了一半的文件
    let temporary = target.parent().unwrap_or(worktree).join(format!(
        ".ftai-worktreeinclude-{}{}",
        short_hash(),
        short_hash()
    ));
    let outcome = (|| {
        std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&temporary)?;
        std::fs::copy(&source, &temporary)?;
        match std::fs::hard_link(&temporary, &target) {
            Ok(()) => Ok(Candidate::Copied),
            Err(error)
                if error.kind() == io::ErrorKind::AlreadyExists && lstat(&target).is_some() =>
            {
                Ok(Candidate::Skipped)
            }
            Err(error) => Err(error),
        }
    })();
    let _ = std::fs::remove_file(&temporary);
    outcome
}
