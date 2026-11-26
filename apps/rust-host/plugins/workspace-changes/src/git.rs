//! git 工作树快照、树对比与忽略判断，同 0.12 的 `workspace-changes/src/git.ts`。
//!
//! 快照写进会话自己的持久存储（`FTAI_HOST_HOME/workspace-changes/<会话 id>/git`，一个最小的裸仓库），以仓库自己的对象库为
//! alternates 读已提交的内容：不往用户的仓库里写任何东西，宿主重启、worktree 删掉后仍能读两侧内容。

use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;

use tokio::io::AsyncWriteExt;

use crate::numstat::{NumstatEntry, parse_name_status, parse_numstat};
use crate::paths::{canonical_path, is_inside, to_posix};

/// 留给诊断的 stderr 尾部。
const STDERR_TAIL_BYTES: usize = 16 * 1024;

/// 一条 git 命令的结果；非零退出是结果，不是异常。
#[derive(Debug, Clone)]
pub struct GitRunResult {
    pub exit_code: Option<i32>,
    pub stdout: String,
    pub stderr: String,
    /// stdout 超过上限、丢了开头。
    pub truncated: bool,
}

/// 每条命令的上限。
#[derive(Debug, Clone, Copy)]
pub struct GitLimits {
    pub timeout: Duration,
    pub output_max_bytes: usize,
}

/// 执行一个确定的 git 可执行文件：清掉外来的 git 配置、限时、限输出。
#[derive(Debug, Clone)]
pub struct GitRunner {
    executable: PathBuf,
    limits: GitLimits,
}

#[derive(Default)]
pub struct RunOptions<'a> {
    pub env: Vec<(&'a str, String)>,
    pub stdin: Option<String>,
    /// 这条命令的 stdout 上限，取代通用的上限。
    pub max_bytes: Option<usize>,
}

fn tail(bytes: Vec<u8>, max: usize) -> (String, bool) {
    if bytes.len() <= max {
        return (String::from_utf8_lossy(&bytes).into_owned(), false);
    }
    (
        String::from_utf8_lossy(&bytes[bytes.len() - max..]).into_owned(),
        true,
    )
}

impl GitRunner {
    pub fn new(executable: PathBuf, limits: GitLimits) -> GitRunner {
        GitRunner { executable, limits }
    }

    /// 找 git：PATH 上的 `git`。macOS 上 `/usr/bin/git` 在没装开发者工具时是个弹安装框的桩，
    /// 要 `xcode-select -p` 成功才算有。没有时为 None（快照的一侧读不出来）。
    pub async fn locate(limits: GitLimits) -> Option<GitRunner> {
        let search = std::env::var_os("PATH")?;
        let name = if cfg!(windows) { "git.exe" } else { "git" };
        let executable = std::env::split_paths(&search)
            .map(|directory| directory.join(name))
            .find(|candidate| candidate.is_file())?;
        if cfg!(target_os = "macos") && executable == Path::new("/usr/bin/git") {
            let selected = tokio::process::Command::new("/usr/bin/xcode-select")
                .arg("-p")
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .status()
                .await
                .is_ok_and(|status| status.success());
            if !selected {
                return None;
            }
        }
        Some(GitRunner::new(executable, limits))
    }

    /// 跑完 `git <args>`。超时、起不来时报错。
    pub async fn run(
        &self,
        args: &[&str],
        cwd: &Path,
        options: RunOptions<'_>,
    ) -> Result<GitRunResult, String> {
        let mut command = tokio::process::Command::new(&self.executable);
        command
            .args(args)
            .current_dir(cwd)
            // 环境里外来的 GIT_CONFIG_KEY_n 不生效
            .env("GIT_CONFIG_COUNT", "0")
            .env("GIT_TERMINAL_PROMPT", "0")
            .env("GIT_OPTIONAL_LOCKS", "0")
            .env("LC_ALL", "C")
            .stdin(if options.stdin.is_some() {
                Stdio::piped()
            } else {
                Stdio::null()
            })
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);
        for (name, value) in &options.env {
            command.env(name, value);
        }
        let mut child = command
            .spawn()
            .map_err(|error| format!("git {}: {error}", args.join(" ")))?;
        if let (Some(input), Some(mut stdin)) = (options.stdin, child.stdin.take()) {
            tokio::spawn(async move {
                let _ = stdin.write_all(input.as_bytes()).await;
            });
        }
        let output = tokio::time::timeout(self.limits.timeout, child.wait_with_output())
            .await
            .map_err(|_| {
                format!(
                    "git {} timed out after {}ms",
                    args.join(" "),
                    self.limits.timeout.as_millis()
                )
            })?
            .map_err(|error| format!("git {}: {error}", args.join(" ")))?;
        let (stdout, truncated) = tail(
            output.stdout,
            options.max_bytes.unwrap_or(self.limits.output_max_bytes),
        );
        let (stderr, _) = tail(output.stderr, STDERR_TAIL_BYTES);
        Ok(GitRunResult {
            exit_code: output.status.code(),
            stdout,
            stderr,
            truncated,
        })
    }
}

/// 非零退出时带上 stderr 报错。
fn ok(result: GitRunResult, what: &str) -> Result<GitRunResult, String> {
    if result.exit_code != Some(0) {
        return Err(format!("{what} failed: {}", result.stderr.trim()));
    }
    Ok(result)
}

/// 读快照对象的位置：会话存储的裸仓库里只有快照新写的对象，已提交的内容经仓库自己的对象库（alternates）读。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SnapshotObjects {
    pub git_dir: PathBuf,
    pub objects: String,
}

/// 会话工作目录所在的仓库，以及它的快照写到哪里。
#[derive(Debug, Clone)]
pub struct GitWorkspace {
    /// 仓库根，所有对比的路径都相对它。
    pub root: PathBuf,
    /// 仓库的 git 目录（index 在这里）。
    pub git_dir: PathBuf,
    /// 存快照对象与每次快照临时 index 的私有目录。
    pub scratch: PathBuf,
    pub snapshots: SnapshotObjects,
    /// 让对象写进私有存储、经仓库的对象库读的环境变量。
    pub env: Vec<(&'static str, String)>,
    /// 快照要跳过的工作区路径：私有目录在工作区里时（临时目录在工作区下）。
    pub excludes: Vec<String>,
}

/// 建出 git 认作仓库所需的最少内容（`HEAD`、`objects/`、`refs/`），不跑 `git init`，免得带进用户的模板与配置。
fn initialize_storage(git_dir: &Path) -> std::io::Result<()> {
    std::fs::create_dir_all(git_dir.join("objects"))?;
    std::fs::create_dir_all(git_dir.join("refs"))?;
    match std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(git_dir.join("HEAD"))
    {
        Ok(mut head) => std::io::Write::write_all(&mut head, b"ref: refs/heads/main\n"),
        Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => Ok(()),
        Err(error) => Err(error),
    }
}

/// 找出工作目录所在的仓库，准备它的快照写到的私有目录（会话存储 `storage` 下的 `git`）。
/// 不在任何仓库里时为 None；其他 git 失败报错。
pub async fn locate_git_workspace(
    git: &GitRunner,
    cwd: &Path,
    storage: &Path,
) -> Result<Option<GitWorkspace>, String> {
    let found = git
        .run(
            &[
                "rev-parse",
                "--show-toplevel",
                "--absolute-git-dir",
                "--git-path",
                "objects",
            ],
            cwd,
            RunOptions::default(),
        )
        .await?;
    if found.exit_code == Some(128) && found.stderr.to_lowercase().contains("not a git repository")
    {
        return Ok(None);
    }
    let found = ok(found, "git rev-parse")?;
    let lines: Vec<PathBuf> = found.stdout.lines().map(|line| cwd.join(line)).collect();
    let [root, git_dir, repository_objects] = lines.as_slice() else {
        return Err(format!("unexpected git rev-parse output: {}", found.stdout));
    };
    // git 给的是解析过符号链接的仓库根；私有目录按同一写法比较
    let scratch = canonical_path(storage);
    let store = storage.join("git");
    initialize_storage(&store).map_err(|error| error.to_string())?;
    let excludes = if is_inside(root, &scratch) {
        vec![to_posix(scratch.strip_prefix(root).unwrap_or(&scratch))]
    } else {
        Vec::new()
    };
    let objects = repository_objects.to_string_lossy().into_owned();
    Ok(Some(GitWorkspace {
        root: root.clone(),
        git_dir: git_dir.clone(),
        env: vec![
            (
                "GIT_OBJECT_DIRECTORY",
                store.join("objects").to_string_lossy().into_owned(),
            ),
            ("GIT_ALTERNATE_OBJECT_DIRECTORIES", objects.clone()),
        ],
        snapshots: SnapshotObjects {
            git_dir: store,
            objects,
        },
        scratch,
        excludes,
    }))
}

/// 在会话存储的裸仓库上执行只读对象的命令（ls-tree、cat-file、diff-tree），不依赖工作区还在。
async fn run_on_snapshots(
    git: &GitRunner,
    snapshots: &SnapshotObjects,
    args: &[&str],
    mut options: RunOptions<'_>,
) -> Result<GitRunResult, String> {
    let git_dir = snapshots.git_dir.to_string_lossy().into_owned();
    let mut full = vec!["--git-dir", git_dir.as_str()];
    full.extend(args);
    options.env.push((
        "GIT_ALTERNATE_OBJECT_DIRECTORIES",
        snapshots.objects.clone(),
    ));
    let cwd = snapshots
        .git_dir
        .parent()
        .unwrap_or(&snapshots.git_dir)
        .to_path_buf();
    git.run(&full, &cwd, options).await
}

/// 把完整的工作区（含未跟踪与改过的文件，不含被忽略的）经从仓库 index 复制出的私有 index 写成树对象。
/// 新的 blob 与树写进私有对象库；仓库的 index、对象库、工作区与引用都不变，进行中的合并保留未解决的条目。
pub async fn snapshot_tree(git: &GitRunner, workspace: &GitWorkspace) -> Result<String, String> {
    let scratch = tempfile::Builder::new()
        .prefix("index-")
        .tempdir_in(&workspace.scratch)
        .map_err(|error| error.to_string())?;
    let index = scratch.path().join("index");
    // 刚 `git init` 的仓库还没有 index：从空的开始
    match std::fs::copy(workspace.git_dir.join("index"), &index) {
        Ok(_) => {}
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(error) => return Err(error.to_string()),
    }
    let mut env = workspace.env.clone();
    env.push(("GIT_INDEX_FILE", index.to_string_lossy().into_owned()));
    let excludes: Vec<String> = workspace
        .excludes
        .iter()
        .map(|path| format!(":(exclude){path}"))
        .collect();
    let mut add = vec!["add", "--all", "--ignore-errors"];
    if !excludes.is_empty() {
        add.extend(["--", "."]);
        add.extend(excludes.iter().map(String::as_str));
    }
    // `--ignore-errors` 跳过读不了的文件、以 1 退出；index 仍是完整的
    let added = git
        .run(
            &add,
            &workspace.root,
            RunOptions {
                env: env.clone(),
                ..RunOptions::default()
            },
        )
        .await?;
    if added.exit_code != Some(1) {
        ok(added, &format!("git add in {}", workspace.root.display()))?;
    }
    let tree = ok(
        git.run(
            &["write-tree"],
            &workspace.root,
            RunOptions {
                env,
                ..RunOptions::default()
            },
        )
        .await?,
        "git write-tree",
    )?;
    Ok(tree.stdout.trim().to_owned())
}

/// 快照树里一个路径上的 blob。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TreeBlob {
    pub oid: String,
    pub size: u64,
}

/// 快照树在一个路径上的 blob；没有，或是 gitlink、树时为 None。
pub async fn tree_blob(
    git: &GitRunner,
    snapshots: &SnapshotObjects,
    tree: &str,
    path: &str,
) -> Result<Option<TreeBlob>, String> {
    // 路径是 pathspec：按字面匹配，文件名里的 `*`、`?`、`[` 不会选中别的条目
    let result = ok(
        run_on_snapshots(
            git,
            snapshots,
            &["ls-tree", "-z", "-l", tree, "--", path],
            RunOptions {
                env: vec![("GIT_LITERAL_PATHSPECS", "1".into())],
                ..RunOptions::default()
            },
        )
        .await?,
        "git ls-tree",
    )?;
    let entry = result.stdout.split('\0').next().unwrap_or_default();
    let Some((meta, _)) = entry.split_once('\t') else {
        return Ok(None);
    };
    let fields: Vec<&str> = meta.split_whitespace().collect();
    let [_, kind, oid, size] = fields.as_slice() else {
        return Ok(None);
    };
    if *kind != "blob" {
        return Ok(None);
    }
    // 存储跨重启保留后，快照引用的已提交对象可能已被仓库清理或仓库已删除，ls-tree 此时把大小写成 BAD；
    // 不能当成「这一侧没有文件」
    let size = size
        .parse()
        .map_err(|_| format!("git ls-tree cannot read blob {oid} at {path}"))?;
    Ok(Some(TreeBlob {
        oid: (*oid).to_owned(),
        size,
    }))
}

/// 一个大小已核对在上限内的 blob 的文本。
pub async fn blob_text(
    git: &GitRunner,
    snapshots: &SnapshotObjects,
    oid: &str,
    max_bytes: usize,
) -> Result<String, String> {
    let result = ok(
        run_on_snapshots(
            git,
            snapshots,
            &["cat-file", "blob", oid],
            RunOptions {
                max_bytes: Some(max_bytes),
                ..RunOptions::default()
            },
        )
        .await?,
        "git cat-file",
    )?;
    if result.truncated {
        return Err(format!("blob {oid} exceeds {max_bytes} bytes"));
    }
    Ok(result.stdout)
}

/// 两棵快照树之间逐文件的行数与变化类型，检出改名。
pub async fn diff_trees(
    git: &GitRunner,
    snapshots: &SnapshotObjects,
    before: &str,
    after: &str,
) -> Result<Vec<(NumstatEntry, String)>, String> {
    if before == after {
        return Ok(Vec::new());
    }
    let numstat = ok(
        run_on_snapshots(
            git,
            snapshots,
            &["diff-tree", "-r", "-M", "-z", "--numstat", before, after],
            RunOptions::default(),
        )
        .await?,
        "git diff-tree",
    )?;
    if numstat.truncated {
        return Err("git diff-tree output exceeded the configured cap".into());
    }
    // 再取一次变化类型：numstat 只有行数，分不出新增、删除与修改
    let named = ok(
        run_on_snapshots(
            git,
            snapshots,
            &[
                "diff-tree",
                "-r",
                "-M",
                "-z",
                "--name-status",
                before,
                after,
            ],
            RunOptions::default(),
        )
        .await?,
        "git diff-tree",
    )?;
    if named.truncated {
        return Err("git diff-tree output exceeded the configured cap".into());
    }
    let statuses = parse_name_status(&named.stdout)?;
    Ok(parse_numstat(&numstat.stdout)?
        .into_iter()
        .map(|entry| {
            let status = statuses
                .get(&entry.path)
                .cloned()
                .unwrap_or_else(|| "M".into());
            (entry, status)
        })
        .collect())
}

/// index 记作 gitlink 的工作区目录：嵌套仓库与子模块，快照不进它们里面，`check-ignore` 也不判断它们。
pub async fn gitlink_paths(
    git: &GitRunner,
    workspace: &GitWorkspace,
) -> Result<std::collections::HashSet<String>, String> {
    let result = ok(
        git.run(
            &["ls-files", "-z", "--stage"],
            &workspace.root,
            RunOptions {
                env: workspace.env.clone(),
                ..RunOptions::default()
            },
        )
        .await?,
        "git ls-files",
    )?;
    Ok(result
        .stdout
        .split('\0')
        .filter(|entry| entry.starts_with("160000 "))
        .filter_map(|entry| entry.split_once('\t').map(|(_, path)| path.to_owned()))
        .collect())
}

/// 工作区路径里被仓库忽略的那些。已跟踪的文件不算（匹配忽略规则也照样在快照里）。
pub async fn ignored_paths(
    git: &GitRunner,
    workspace: &GitWorkspace,
    paths: &[String],
) -> Result<std::collections::HashSet<String>, String> {
    if paths.is_empty() {
        return Ok(Default::default());
    }
    let result = git
        .run(
            &["check-ignore", "-z", "--stdin"],
            &workspace.root,
            RunOptions {
                env: workspace.env.clone(),
                stdin: Some(format!("{}\0", paths.join("\0"))),
                ..RunOptions::default()
            },
        )
        .await?;
    if result.exit_code == Some(1) {
        return Ok(Default::default());
    }
    Ok(ok(result, "git check-ignore")?
        .stdout
        .split('\0')
        .filter(|path| !path.is_empty())
        .map(str::to_owned)
        .collect())
}
