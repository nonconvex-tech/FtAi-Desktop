//! 会话的工作目录（0.12 的 `working-directory` 与 `tool-working-directory`，连同 0.12 派生的 working-directory 插件的那一处
//! 改动）。0.12 派生成插件只是因为改不了宿主；Rust 宿主的核心就是这一层，直接写在这里。
//!
//! - 当前目录不做 IO：日志里最后一次 `working-directory/change`，没有时会话头的目录，再没有时宿主的默认目录。
//! - 每一步组装之前确认它还在（[`Engine::ensure_working_directory`]）：还在而日志与会话头都没有记过时补记一条；不在了时
//!   退回会话的项目目录并告诉模型。0.12 派生的改动：托管 worktree 目录（`FTAI_HOST_HOME/worktrees`）下的目录不在了时不退回
//!   （那是用户的另一份检出），这一轮报错，等界面恢复。
//! - `working_directory` 工具读当前目录或换目录：相对路径按当前目录解析，必须是已有的目录，记下 realpath 并告诉模型。
//!   已经在跑的命令与终端留在原来的目录。
//! - 界面在轮次外也换目录：worktree 会话发送前（ftaiSessions.setWorkingDirectory）。0.12 里调用方先拿到活着的 Agent
//!   （持有会话的写锁）；这里由换目录与确认自己取写句柄，同第一次发送。
//! - 终端起进程前只读地取目录（[`Engine::resolve_working_directory`]）：判断同确认，但不取写锁、不记变化。并存期会话可能
//!   正在 0.12 上跑（写锁在它手里），终端照样起得来；目录不在了的那一笔由持有会话的宿主在下一步确认时记下，模型看到的
//!   与 0.12 一样。
//!
//! 同一个会话的确认与换目录按到达顺序串行（同 0.12 的 serialize，[`LiveSession`] 上的目录锁）：两者都要读目录再记下
//! 变化，轮次里的确认与界面在这一轮进行中到达的换目录不能交错。只读地取不写，不排进去。

use std::path::{Component, Path, PathBuf};
use std::sync::{Arc, Weak};

use anyhow::Context as _;
use ftai_ext::{
    ApiError, Caller, ToolExecution, ToolSchema, WORKING_DIRECTORY_API, WorkingDirectoryApi,
};
use ftai_framework::{Context, PluginSpec};
use ftai_remote::RemoteError;
use ftai_session::Event;
use futures::FutureExt;
use futures::future::BoxFuture;
use serde_json::{Value, json};

use crate::engine::{Engine, LiveSession, ReadError};
use crate::inbox::Target;
use crate::prompt;
use crate::registry::{TOOLS, Tool, ToolExecutor, ToolGroup, ToolResult};
use crate::remote::ENGINE;

/// 确认目录或换目录失败。调用方按种类给出不同的错误（0.12 的 `ftai-sessions/not-live` 与
/// `ftai-sessions/invalid-directory`）；文字给模型与日志用。
#[derive(Debug)]
pub enum DirectoryError {
    /// 会话写不了：打不开写（0.12 正开着它时是 `ftai_session::lock::AlreadyOwned`，或会话已经不在磁盘上），或写入失败。
    NotWritable(anyhow::Error),
    /// 目录不存在或不是目录、要换的路径为空，或托管 worktree 目录不在了。
    InvalidDirectory(String),
    /// 只读地取目录时会话日志读不出来（[`Engine::resolve_working_directory`] 才有）。
    Unreadable(anyhow::Error),
}

impl std::fmt::Display for DirectoryError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            DirectoryError::NotWritable(error) | DirectoryError::Unreadable(error) => {
                write!(f, "{error:#}")
            }
            DirectoryError::InvalidDirectory(message) => f.write_str(message),
        }
    }
}

impl std::error::Error for DirectoryError {}

/// 会话不存在或写不了（0.12 正开着它）：界面据此跳过、下次发送前再对齐。
const NOT_LIVE: &str = "ftai-sessions/not-live";
/// 目录不对；说明放进 details（同 0.12）。
const INVALID_DIRECTORY: &str = "ftai-sessions/invalid-directory";

fn not_live(session_id: &str) -> RemoteError {
    RemoteError::new(NOT_LIVE, format!("session \"{session_id}\" is not live"))
}

/// 确认或换目录的失败给调用方的样子（界面与插件同一套错误码）。
fn directory_error(session_id: &str, error: DirectoryError) -> RemoteError {
    match error {
        DirectoryError::NotWritable(_) => not_live(session_id),
        DirectoryError::InvalidDirectory(message) => {
            RemoteError::new(INVALID_DIRECTORY, message.clone())
                .with_details(json!({ "message": message }))
        }
        // 只有只读地取目录才给它，换目录不会；不并进 not-live（界面会当作可以跳过）
        error @ DirectoryError::Unreadable(_) => RemoteError::internal(error),
    }
}

/// 按会话 id 换目录（界面的 `ftaiSessions.setWorkingDirectory` 与插件的 `workingDirectory.set` 共用）：记进会话后返回规范化的绝对路径。
pub async fn set_for_session(
    engine: &Engine,
    session_id: &str,
    path: &str,
) -> Result<PathBuf, RemoteError> {
    let session = engine
        .session(session_id)
        .map_err(RemoteError::internal)?
        .ok_or_else(|| not_live(session_id))?;
    engine
        .change_working_directory(&session, path)
        .await
        .map_err(|error| directory_error(session_id, error))
}

/// 目录不在的统一说法（0.12 的措辞）。
fn missing(path: &str) -> DirectoryError {
    DirectoryError::InvalidDirectory(format!(
        "working-directory: directory does not exist: {}",
        quoted(path)
    ))
}

/// 会话当前的工作目录（0.12 的 `workingDirectory.get`）。
pub fn current(events: &[Event], header_cwd: Option<&str>, default: &Path) -> PathBuf {
    recorded(events)
        .or_else(|| header_cwd.map(PathBuf::from))
        .unwrap_or_else(|| default.to_path_buf())
}

/// 日志里最后一次记下的目录。
fn recorded(events: &[Event]) -> Option<PathBuf> {
    events
        .iter()
        .rev()
        .find(|event| event.kind == "working-directory/change")
        .and_then(|event| event.data["cwd"].as_str().map(PathBuf::from))
}

impl Engine {
    /// 会话当前的工作目录（不做 IO）。
    pub fn working_directory(&self, session: &LiveSession) -> PathBuf {
        let state = session.state.lock().unwrap();
        current(
            &state.events,
            state.header.cwd.as_deref(),
            &self.default_cwd,
        )
    }

    /// 一份日志里记着的目录（不做 IO）。
    fn recorded_directory(&self, events: &[Event], header_cwd: Option<&str>) -> Recorded {
        Recorded {
            current: current(events, header_cwd, &self.default_cwd),
            noted: recorded(events).is_some() || header_cwd.is_some(),
            original: header_cwd.map_or_else(|| self.default_cwd.clone(), PathBuf::from),
        }
    }

    /// 确认与只读地取共用的判断（0.12 的 `ensure` 里不写日志的部分）：目录还在就用；不在了退回会话的项目目录（realpath）；
    /// 0.12 派生的改动：托管目录（worktree）下的不在了不退回，那是用户的另一份检出，报错等界面恢复。
    async fn judge(&self, recorded: &Recorded) -> Result<Judgment, DirectoryError> {
        if is_directory(&recorded.current).await {
            return Ok(Judgment::Present);
        }
        if self
            .managed_worktree_roots
            .iter()
            .any(|root| is_within(root, &recorded.current))
        {
            return Err(missing(&recorded.current.to_string_lossy()));
        }
        let original = &recorded.original;
        Ok(Judgment::Restored(
            directory(&original.to_string_lossy(), original).await?,
        ))
    }

    /// 确认当前目录还在（0.12 的 `ensure`），返回要用的目录：每一步组装之前、bash 起命令前。不在了时退回会话的项目目录并
    /// 告诉模型；托管 worktree 目录下的目录不在了时失败。可以在轮次外调用。
    pub async fn ensure_working_directory(
        &self,
        session: &LiveSession,
    ) -> Result<PathBuf, DirectoryError> {
        let _serial = session.directory.lock().await;
        // 先取写句柄再读当前目录：打开时以加锁后读到的日志为准（读出之后 0.12 可能又写过）
        self.open_for_writing(session)
            .map_err(DirectoryError::NotWritable)?;
        let recorded = {
            let state = session.state.lock().unwrap();
            self.recorded_directory(&state.events, state.header.cwd.as_deref())
        };
        match self.judge(&recorded).await? {
            Judgment::Present => {
                if !recorded.noted {
                    session
                        .record_one(Event::new(
                            "working-directory/change",
                            json!({ "cwd": recorded.current }),
                        ))
                        .map_err(DirectoryError::NotWritable)?;
                }
                Ok(recorded.current)
            }
            Judgment::Restored(restored) => {
                commit(session, &recorded.current, &restored, true)?;
                Ok(restored)
            }
        }
    }

    /// 只读地取要用的目录（终端起进程前）：判断同 [`Engine::ensure_working_directory`]，但不取写锁、不记变化。
    ///
    /// - 日志的读法同插件只读地读会话（[`Engine::read_recorded`]）：写方用内存里的，不是写方时每次从磁盘现读（0.12 可能
    ///   刚换过目录）；还没落盘的新会话只有会话头；读到过事件、磁盘上却读不出来的报 [`DirectoryError::Unreadable`]。
    /// - 不排进确认与换目录的串行：它不写，不会与它们交错出错的记录；读到的是那一刻已经记下的目录（同 0.12 的 `get`），
    ///   也不会被轮次里正在进行的确认挡住。
    /// - 目录不在了时返回退回后的项目目录，那一笔变化与给模型的提示由持有会话的宿主在下一步确认时记下。
    pub async fn resolve_working_directory(
        &self,
        session: &LiveSession,
    ) -> Result<PathBuf, DirectoryError> {
        let read = self
            .read_recorded(&session.id, Some(session))
            .map_err(|error| match error {
                ReadError::Unreadable(error) => DirectoryError::Unreadable(error),
                // 给了内存里的会话就不会没有
                ReadError::NotFound => {
                    DirectoryError::Unreadable(anyhow::anyhow!("session {} not found", session.id))
                }
            })?;
        let recorded = self.recorded_directory(&read.events, read.header.cwd.as_deref());
        Ok(match self.judge(&recorded).await? {
            Judgment::Present => recorded.current,
            Judgment::Restored(restored) => restored,
        })
    }

    /// 换目录（0.12 的 `set`）：相对路径按当前目录解析，必须是已有的目录。返回 realpath。可以在轮次外调用。
    pub async fn change_working_directory(
        &self,
        session: &LiveSession,
        path: &str,
    ) -> Result<PathBuf, DirectoryError> {
        // 拒绝纯空白路径，避免被拼成相对路径后报出 `directory does not exist: "   "` 的误导错误。
        if path.trim().is_empty() {
            return Err(DirectoryError::InvalidDirectory(
                "working-directory: cd must not be empty".into(),
            ));
        }
        let _serial = session.directory.lock().await;
        self.open_for_writing(session)
            .map_err(DirectoryError::NotWritable)?;
        let current = self.working_directory(session);
        let directory = directory(path, &current).await?;
        commit(session, &current, &directory, false)?;
        Ok(directory)
    }
}

/// 日志里记着的目录：当前目录、日志或会话头是否记过它、会话的项目目录。
struct Recorded {
    current: PathBuf,
    noted: bool,
    original: PathBuf,
}

/// 确认的结论：目录还在，或不在了、退回到这个项目目录。
enum Judgment {
    Present,
    Restored(PathBuf),
}

async fn is_directory(path: &Path) -> bool {
    tokio::fs::metadata(path)
        .await
        .is_ok_and(|metadata| metadata.is_dir())
}

/// 解析成已有的目录（0.12 的 `directory`：按 `cwd` 解析、确认是目录，返回 realpath）。
async fn directory(path: &str, cwd: &Path) -> Result<PathBuf, DirectoryError> {
    let target = cwd.join(path);
    if is_directory(&target).await
        && let Ok(real) = tokio::fs::canonicalize(&target).await
    {
        return Ok(real);
    }
    Err(missing(path))
}

/// 记下目录变化，并告诉模型（0.12 的 `commit`：提示放进插话，下一步交给模型）。
fn commit(
    session: &LiveSession,
    previous: &Path,
    directory: &Path,
    recovered: bool,
) -> Result<(), DirectoryError> {
    if previous == directory {
        return Ok(());
    }
    session
        .record_one(Event::new(
            "working-directory/change",
            json!({ "cwd": directory }),
        ))
        .map_err(DirectoryError::NotWritable)?;
    let (previous, directory) = (
        quoted(&previous.to_string_lossy()),
        quoted(&directory.to_string_lossy()),
    );
    let text = if recovered {
        format!(
            "The working directory {previous} is unavailable. The working directory is now {directory}."
        )
    } else {
        format!("The working directory changed from {previous} to {directory}.")
    };
    let notice = prompt::user_message(&text, json!({ "kind": "working-directory" }));
    session
        .splice(Target::NextStep, usize::MAX, 0, vec![notice], true)
        .map_err(DirectoryError::NotWritable)?;
    Ok(())
}

fn quoted(text: &str) -> String {
    serde_json::to_string(text).unwrap_or_default()
}

/// `path` 是 `root` 本身或在它之下（按路径分段比较，同 0.12 派生插件的 `isWithin`；Windows 上不区分大小写）。
fn is_within(root: &Path, path: &Path) -> bool {
    let normalize = |path: &Path| -> Vec<String> {
        path.components()
            .filter(|component| !matches!(component, Component::CurDir))
            .map(|component| {
                let part = component.as_os_str().to_string_lossy();
                if cfg!(windows) {
                    part.to_lowercase()
                } else {
                    part.into_owned()
                }
            })
            .collect()
    };
    let (root, path) = (normalize(root), normalize(path));
    path.len() >= root.len() && path[..root.len()] == root[..]
}

/// `working_directory` 工具（0.12 的 `tool-working-directory`）。
struct WorkingDirectoryTool {
    engine: Weak<Engine>,
}

impl ToolExecutor for WorkingDirectoryTool {
    fn execute(&self, exec: ToolExecution, _cwd: PathBuf) -> BoxFuture<'static, ToolResult> {
        let engine = self.engine.upgrade();
        async move {
            let session = engine
                .as_ref()
                .and_then(|engine| engine.session(&exec.agent.id).ok().flatten());
            let (Some(engine), Some(session)) = (engine, session) else {
                return ToolResult::error("working_directory requires an agent Session");
            };
            let value = crate::args::parse(&exec.arguments);
            let violations = crate::args::violations(&parameters(), &value);
            if !violations.is_empty() {
                return ToolResult::failed(
                    &format!("invalid arguments: {}", violations.join("; ")),
                    "ToolArgsError",
                    "INVALID_ARGS",
                );
            }
            let changed = match value["cd"].as_str() {
                None => engine.ensure_working_directory(&session).await,
                Some(path) => engine.change_working_directory(&session, path).await,
            };
            match changed {
                Ok(cwd) => ToolResult::ok(cwd.to_string_lossy()),
                Err(error) => ToolResult::error(&error.to_string()),
            }
        }
        .boxed()
    }
}

fn parameters() -> Value {
    json!({
        "type": "object",
        "properties": {
            "cd": {
                "type": "string",
                "description": "Existing directory to enter. Omit to read the current directory."
            }
        }
    })
}

/// 给 TS 插件的服务（`workingDirectory`）。不持有引擎：服务存在插件框架里，引擎也持有框架的上下文。
struct Service(Weak<Engine>);

pub(crate) fn provide(ctx: &Context, engine: &Arc<Engine>) -> anyhow::Result<()> {
    ctx.provide(
        WORKING_DIRECTORY_API,
        Arc::new(Service(Arc::downgrade(engine))) as Arc<dyn WorkingDirectoryApi>,
    )?;
    Ok(())
}

fn api_error(error: RemoteError) -> anyhow::Error {
    let code = match error.code.as_str() {
        NOT_LIVE => NOT_LIVE,
        INVALID_DIRECTORY => INVALID_DIRECTORY,
        _ => return anyhow::anyhow!(error.message),
    };
    ApiError::new(code, error.message).into()
}

fn text(path: &Path) -> String {
    path.to_string_lossy().into_owned()
}

impl Service {
    fn engine(&self) -> anyhow::Result<Arc<Engine>> {
        self.0.upgrade().context("the agent core is gone")
    }
}

impl WorkingDirectoryApi for Service {
    fn get(
        &self,
        _caller: &Caller,
        session_id: String,
    ) -> BoxFuture<'static, anyhow::Result<String>> {
        let engine = self.engine();
        async move {
            let engine = engine?;
            let session = engine
                .session(&session_id)?
                .ok_or_else(|| api_error(not_live(&session_id)))?;
            Ok(text(&engine.working_directory(&session)))
        }
        .boxed()
    }

    fn ensure(
        &self,
        _caller: &Caller,
        session_id: String,
    ) -> BoxFuture<'static, anyhow::Result<String>> {
        let engine = self.engine();
        async move {
            let engine = engine?;
            let session = engine
                .session(&session_id)?
                .ok_or_else(|| api_error(not_live(&session_id)))?;
            let directory = engine
                .ensure_working_directory(&session)
                .await
                .map_err(|error| api_error(directory_error(&session_id, error)))?;
            Ok(text(&directory))
        }
        .boxed()
    }

    fn set(
        &self,
        _caller: &Caller,
        session_id: String,
        path: String,
    ) -> BoxFuture<'static, anyhow::Result<String>> {
        let engine = self.engine();
        async move {
            let directory = set_for_session(&*engine?, &session_id, &path)
                .await
                .map_err(api_error)?;
            Ok(text(&directory))
        }
        .boxed()
    }

    fn default_directory(&self, _caller: &Caller) -> BoxFuture<'static, anyhow::Result<String>> {
        let engine = self.engine();
        async move { Ok(text(&engine?.default_cwd)) }.boxed()
    }
}

/// `working_directory` 在索引表里的组。
const GROUP: &str = "working-directory";

/// `working_directory` 工具作为一个核心插件（0.12 的 tool-working-directory）。
pub fn plugin() -> PluginSpec {
    PluginSpec::new("tool-working-directory", |ctx: Context, (): ()| async move {
        let registry = ctx
            .get(TOOLS)
            .ok_or_else(|| anyhow::anyhow!("tool registry is gone"))?;
        let engine = ctx
            .get(ENGINE)
            .ok_or_else(|| anyhow::anyhow!("agent engine is gone"))?;
        // 用得少，按需加载
        registry.register_deferred(
            &ctx,
            None,
            GROUP,
            Tool {
                schema: ToolSchema {
                    name: "working_directory".into(),
                    description: "Read the current working directory, or change it with cd. Relative paths use the current directory. Existing shells and running processes keep their own directories.".into(),
                    parameters: parameters(),
                },
                executor: Arc::new(WorkingDirectoryTool {
                    engine: Arc::downgrade(&engine),
                }),
                needs_approval: false,
            },
        )?;
        registry.tool_group(
            &ctx,
            GROUP,
            ToolGroup {
                purpose: "Read or change the session's working directory".into(),
                instructions: String::new(),
            },
        );
        Ok(())
    })
    .inject(&[TOOLS.name(), ENGINE.name()])
}

/// `worktree` 是 `repo` 所在项目的托管 worktree：直接在某个托管目录（宿主数据目录的 `worktrees`）下，且它属于项目的仓库
/// 或项目里的子模块。只读文件、不起 git：worktree 的 `.git` 文件写着 `gitdir: <仓库的 git 目录>/worktrees/<名字>`，
/// 与项目最近的 `.git` 对应的 git 目录比对；等于它，或在它的 `modules/` 下（项目里的子模块，如商业仓里的开源仓）都算。
/// 建在项目里、换进它的 worktree 干活的会话（界面的 worktree 对话、主动助理的工单）据此把沙箱可写根跟过去，见 crate::permissions。
/// 子模块本来就在项目目录里、可写，跟进它的 worktree 不扩大可写范围；外层仓库的不算（项目是子模块时，外层仓库的 git 目录不在它名下）。
pub(crate) fn managed_worktree_of(roots: &[PathBuf], worktree: &Path, repo: &Path) -> bool {
    let Ok(worktree) = std::fs::canonicalize(worktree) else {
        return false;
    };
    let in_managed_root = roots.iter().any(|root| {
        std::fs::canonicalize(root).is_ok_and(|root| worktree.parent() == Some(root.as_path()))
    });
    if !in_managed_root {
        return false;
    }
    // `<git 目录>/worktrees/<名字>` 往上两级是这个仓库的 git 目录
    let Some(own) = git_dir(&worktree.join(".git")).and_then(|gitdir| {
        gitdir
            .parent()
            .filter(|dir| dir.ends_with("worktrees"))
            .and_then(Path::parent)
            .map(Path::to_path_buf)
    }) else {
        return false;
    };
    // 项目目录可以是仓库里的子目录：往上找最近的 `.git`（目录或子模块的 `.git` 文件），不越过它去找外层仓库
    let Some(project) = std::fs::canonicalize(repo).ok().and_then(|repo| {
        repo.ancestors()
            .map(|dir| dir.join(".git"))
            .find(|git| git.exists())
            .and_then(|git| git_dir(&git))
    }) else {
        return false;
    };
    // 项目本身是 linked worktree 时按它所属仓库的 git 目录算
    let project = match project.parent() {
        Some(parent) if parent.ends_with("worktrees") => {
            parent.parent().map_or(project.clone(), Path::to_path_buf)
        }
        _ => project,
    };
    own == project || own.starts_with(project.join("modules"))
}

/// `.git` 对应的 git 目录（规范化）：是目录就是它；是文件（子模块、linked worktree）时读 `gitdir:`，相对路径按 `.git` 所在目录解析。
fn git_dir(dot_git: &Path) -> Option<PathBuf> {
    if dot_git.is_dir() {
        return std::fs::canonicalize(dot_git).ok();
    }
    let text = std::fs::read_to_string(dot_git).ok()?;
    let dir = PathBuf::from(text.trim().strip_prefix("gitdir:")?.trim());
    std::fs::canonicalize(dot_git.parent()?.join(dir)).ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_managed_worktree_belongs_to_its_own_repository_only() {
        let home = tempfile::tempdir().unwrap();
        let root = home.path().join("worktrees");
        let repo = home.path().join("repo");
        let other = home.path().join("other");
        for dir in [&repo, &other] {
            std::fs::create_dir_all(dir.join(".git/worktrees/repo-1a2b3c4d")).unwrap();
            std::fs::create_dir_all(dir.join("src")).unwrap();
        }
        let worktree = root.join("repo-1a2b3c4d");
        std::fs::create_dir_all(&worktree).unwrap();
        let gitdir = repo.join(".git/worktrees/repo-1a2b3c4d");
        std::fs::write(
            worktree.join(".git"),
            format!("gitdir: {}\n", gitdir.display()),
        )
        .unwrap();
        let roots = [root.clone()];
        assert!(managed_worktree_of(&roots, &worktree, &repo));
        // 项目是仓库里的子目录
        assert!(managed_worktree_of(&roots, &worktree, &repo.join("src")));
        assert!(!managed_worktree_of(&roots, &worktree, &other));
        // 不在托管目录下的检出不算
        let elsewhere = home.path().join("elsewhere");
        std::fs::create_dir_all(&elsewhere).unwrap();
        std::fs::write(
            elsewhere.join(".git"),
            format!("gitdir: {}\n", gitdir.display()),
        )
        .unwrap();
        assert!(!managed_worktree_of(&roots, &elsewhere, &repo));
        assert!(!managed_worktree_of(&roots, &repo, &repo));
    }

    /// 商业仓里套着子模块 upstream（同 `git submodule add` 与 `git worktree add` 的实际布局）。
    #[test]
    fn a_submodule_worktree_belongs_to_the_enclosing_project_not_the_other_way_round() {
        let home = tempfile::tempdir().unwrap();
        let root = home.path().join("worktrees");
        let outer = home.path().join("commercial");
        let module = outer.join(".git/modules/upstream");
        std::fs::create_dir_all(outer.join(".git/worktrees/commercial-1")).unwrap();
        std::fs::create_dir_all(module.join("worktrees/upstream-1")).unwrap();
        let submodule = outer.join("upstream");
        std::fs::create_dir_all(&submodule).unwrap();
        std::fs::write(submodule.join(".git"), "gitdir: ../.git/modules/upstream\n").unwrap();
        let checkout = |name: &str, gitdir: PathBuf| {
            let worktree = root.join(name);
            std::fs::create_dir_all(&worktree).unwrap();
            std::fs::write(
                worktree.join(".git"),
                format!("gitdir: {}\n", gitdir.display()),
            )
            .unwrap();
            worktree
        };
        let outer_worktree = checkout("commercial-1", outer.join(".git/worktrees/commercial-1"));
        let module_worktree = checkout("upstream-1", module.join("worktrees/upstream-1"));
        let roots = [root];
        // 会话建在商业仓：子模块的 worktree 与商业仓自己的都算
        assert!(managed_worktree_of(&roots, &module_worktree, &outer));
        assert!(managed_worktree_of(&roots, &outer_worktree, &outer));
        // 直接打开子模块：只认它自己的，外层仓库的不算
        assert!(managed_worktree_of(&roots, &module_worktree, &submodule));
        assert!(!managed_worktree_of(&roots, &outer_worktree, &submodule));
    }

    #[test]
    fn within_compares_whole_segments() {
        let root = Path::new("/home/a/.ftai/worktrees");
        assert!(is_within(root, Path::new("/home/a/.ftai/worktrees")));
        assert!(is_within(
            root,
            Path::new("/home/a/.ftai/worktrees/repo-1/src")
        ));
        assert!(!is_within(
            root,
            Path::new("/home/a/.ftai/worktrees-old/repo")
        ));
        assert!(!is_within(root, Path::new("/home/a/.ftai")));
    }

    #[test]
    fn current_falls_back_to_the_header_then_the_default() {
        let change = Event::new("working-directory/change", json!({ "cwd": "/b" }));
        let default = Path::new("/default");
        assert_eq!(
            current(std::slice::from_ref(&change), Some("/a"), default),
            PathBuf::from("/b")
        );
        assert_eq!(current(&[], Some("/a"), default), PathBuf::from("/a"));
        assert_eq!(current(&[], None, default), PathBuf::from("/default"));
    }
}
