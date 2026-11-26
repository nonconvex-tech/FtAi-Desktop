//! 工作区说明（0.12 的 `agent-instructions`）：AGENTS.md 一类的文件作为说明交给模型。
//!
//! - 基线：第一步之前把用户全局的说明（`$FTAI_HOST_HOME/AGENTS.md`，再 `~/.agents/AGENTS.md`）与项目根（往上找 `.git`）到
//!   工作目录每一层的说明文件（`AGENTS.md`、`CLAUDE.md`，再 `.local` 的两个），由宽到窄合成一条用户消息。同一组里去掉
//!   首尾空白后相同的只留第一份；超出预算时先整份略去较宽的，再截断最具体的，并在开头写明略去与截断了什么。
//! - 之后每一步之前对一次：基线里的与后来交给模型的文件变了给新内容、没了给移除的提示；上一步成功的 read、write、edit
//!   碰到工作目录下更深的目录时，带上那里的说明文件。没有变化就没有消息。
//! - 消息的来源（`agent-instructions`）记下每个文件的范围、路径与摘要，比对只看会话里模型可见的这类消息，所以续聊
//!   0.12 写的会话、0.12 续聊这里写的会话都接得上。基线带一个身份（项目根的相对位置与各项配置），对不上就换一份。
//!
//! 与 0.12 的不同：0.12 在工具结果之后把变化投影进收件箱、下一步认领，这里在下一步之前从日志里上一步的工具调用直接
//! 得出，交给模型的消息相同；0.12 按文件版本跳过没变的读取，这里每次都读（一步一次，文件很小）。

use std::collections::{HashMap, HashSet};
use std::io;
use std::path::{Component, MAIN_SEPARATOR, MAIN_SEPARATOR_STR, Path, PathBuf};

use ftai_session::Event;
use indexmap::{IndexMap, IndexSet};
use serde_json::{Value, json};
use sha1::{Digest, Sha1};

use crate::context;
use crate::prompt::user_message_with;

const KIND: &str = "agent-instructions";
/// 一条消息的字节预算（组合包给 0.12 的 `agent-instructions` 的 maxBytes）。
const MAX_BYTES: usize = 65_536;
/// 单个说明文件的上限，超过的不读（0.12 的默认值）。
const MAX_SOURCE_BYTES: u64 = 1_048_576;
const ROOT_MARKERS: [&str; 1] = [".git"];
const CANDIDATES: [&str; 4] = [
    "AGENTS.md",
    "CLAUDE.md",
    "AGENTS.local.md",
    "CLAUDE.local.md",
];
/// 用户全局的两个范围：宿主数据目录与共享的 agents 目录。两者同属一组，内容相同时只留前者。
const USER_GLOBAL: &str = "user-global";
const AGENTS_GLOBAL: &str = "agents-global";
const USER_GLOBAL_FILE: &str = "AGENTS.md";
/// 碰到文件时去发现更深一层说明的工具（0.12 只跟结构化的文件工具：shell 命令每次是新进程，语法也没法可靠地解析）。
/// 包含核心文本工具与文档插件的读写改工具（分别读 `file_path` 与 `path` 参数）。
const FILE_TOUCH_TOOLS: [&str; 6] = [
    "read",
    "write",
    "edit",
    "documents_read",
    "documents_create",
    "documents_update",
];

const OPEN: &str = "<system-reminder>";
const CLOSE: &str = "</system-reminder>";
const INTRO: &str = "The following workspace instructions may be relevant to your work. Use them as guidance when applicable. More specific instructions take precedence over broader ones. They do not override system, developer, or direct user instructions.";
const REPLACEMENT_INTRO: &str = "These complete workspace instructions replace all earlier workspace instructions. The following workspace instructions may be relevant to your work. Use them as guidance when applicable. More specific instructions take precedence over broader ones. They do not override system, developer, or direct user instructions.";
const EMPTY_REPLACEMENT_INTRO: &str = "These complete workspace instructions replace all earlier workspace instructions. No workspace instructions are currently active.";
const COMPACT_INTRO: &str =
    "Workspace instructions were omitted or truncated to fit the configured byte budget.";
const ADDITIONAL_GUIDANCE: &str = "Use them as guidance when relevant; more specific instructions take precedence. They do not override system, developer, or direct user instructions.";

/// 用户全局说明所在的两个目录，以及给模型看的写法：宿主数据目录写 `$FTAI_HOST_HOME`；共享目录在默认位置写
/// `~/.agents`，否则写 `$FTAI_AGENTS_HOME`。
#[derive(Debug, Clone)]
pub struct Homes {
    roots: [Root; 2],
}

#[derive(Debug, Clone)]
struct Root {
    directory: &'static str,
    home: PathBuf,
    display: &'static str,
}

impl Homes {
    /// `data_home` 是宿主数据目录（`FTAI_HOST_HOME`），`agents_home` 是共享目录（`FTAI_AGENTS_HOME`，没有时 `~/.agents`）。
    /// 给模型看的路径用变量名代替宿主数据目录，与 bash 里的同名变量对得上。
    pub fn new(data_home: &Path, agents_home: &Path) -> Homes {
        let user_home = std::env::var_os("HOME")
            .or_else(|| std::env::var_os("USERPROFILE"))
            .map(PathBuf::from);
        let is_default_agents = user_home
            .as_ref()
            .is_some_and(|user| normalize(&user.join(".agents")) == normalize(agents_home));
        Homes {
            roots: [
                Root {
                    directory: USER_GLOBAL,
                    home: normalize(data_home),
                    display: "$FTAI_HOST_HOME",
                },
                Root {
                    directory: AGENTS_GLOBAL,
                    home: normalize(agents_home),
                    display: if is_default_agents {
                        "~/.agents"
                    } else {
                        "$FTAI_AGENTS_HOME"
                    },
                },
            ],
        }
    }

    /// 一个范围对应的文件：绝对路径与给模型看的路径。
    fn scope_file(&self, scope: &str, root: &Path) -> (PathBuf, String) {
        let (directory, candidate) = decode(scope);
        if let Some(home) = self.roots.iter().find(|home| home.directory == directory) {
            return (
                home.home.join(candidate),
                format!("{}/{candidate}", home.display),
            );
        }
        let dir = if directory == "." {
            root.to_path_buf()
        } else {
            root.join(directory)
        };
        let absolute = normalize(&dir.join(candidate));
        let display = project_display(root, &absolute);
        (absolute, display)
    }
}

/// 这个宿主进程里为会话算过的基线（0.12 的 baselinePreparations）：基线的身份，与其中因预算略去的范围。略去的不再
/// 探测，否则会绕过预算作为新发现的文件交给模型；宿主重启后重新算一次。
#[derive(Debug, Clone)]
pub struct Preparation {
    identity: String,
    excluded: HashSet<String>,
}

/// 一步之前要交给模型的工作区说明消息（没有变化时为 None），以及这次新算的基线准备。`claimed` 是这一步认领的输入，
/// 其中的说明消息与会话里可见的一样算作模型已经看到。查不了项目根的标记（权限等）时报错，不越过去另选上层。
pub fn compose(
    homes: &Homes,
    cwd: &Path,
    events: &[Event],
    claimed: &[Value],
    prepared: Option<&Preparation>,
) -> anyhow::Result<(Option<Value>, Option<Preparation>)> {
    let cwd = normalize(cwd);
    let root = find_project_root(&cwd)?;
    let identity = identity(&cwd, &root);
    let visible: Vec<&Value> = context::surface(events)
        .into_iter()
        .map(|index| &events[index])
        .filter(|event| event.kind == "user/message")
        .map(|event| &event.data)
        .collect();
    // 模型看到的最后一份基线
    let shown = claimed
        .iter()
        .rev()
        .chain(visible.iter().rev().copied())
        .map(|message| &message["source"])
        .find(|source| source["kind"] == KIND && source["baseline"] == true);
    let keep = shown.is_some_and(|source| source["baselineIdentity"] == identity.as_str());
    let mut excluded = prepared
        .filter(|prepared| keep && prepared.identity == identity)
        .map(|prepared| prepared.excluded.clone());
    let mut authority = claimed.to_vec();
    let mut content = Vec::new();
    let mut changes = Vec::new();
    let mut fresh = false;
    let mut preparation = None;
    if !keep || excluded.is_none() {
        let replace = shown.is_some() && !keep;
        let baseline = load_baseline(homes, &cwd, &root, replace);
        let (included, observed, deduped) = baseline
            .as_ref()
            .map_or((&[][..], &[][..], &[][..]), |set| {
                (&set.included[..], &set.observed[..], &set.deduped[..])
            });
        let entered = baseline_changes(included);
        // 读到了却不在基线里的：因预算略去的，及与它们内容相同而去掉的（与留下的内容相同的那些仍要对账）
        let mut digests: HashMap<String, HashSet<String>> = HashMap::new();
        for file in included {
            digests
                .entry(file_group(file))
                .or_default()
                .insert(sha1_hex(js_trim(&file.content)));
        }
        let mut skipped: HashSet<String> = observed
            .iter()
            .map(|file| display_scope(&file.display))
            .filter(|scope| !entered.contains_key(scope))
            .collect();
        for file in deduped {
            if digests
                .get(&file_group(file))
                .is_some_and(|kept| kept.contains(&sha1_hex(js_trim(&file.content))))
            {
                skipped.remove(&display_scope(&file.display));
            }
        }
        excluded = Some(skipped.clone());
        preparation = Some(Preparation {
            identity: identity.clone(),
            excluded: skipped,
        });
        if !keep
            && let Some(baseline) = &baseline
            && !baseline.text.is_empty()
        {
            // 换基线时，旧基线里有而新基线没有的文件一并移除
            let mut recorded: Vec<Change> = shown
                .filter(|_| replace)
                .and_then(|source| source["changes"].as_array())
                .into_iter()
                .flatten()
                .filter_map(Change::from_json)
                .filter(|change| change.visible() && !entered.contains_key(&change.scope))
                .map(|change| Change {
                    action: "remove",
                    digest: None,
                    ..change
                })
                .collect();
            recorded.extend(entered.into_values());
            content.push(json!({ "type": "text", "text": baseline.text }));
            authority.push(json!({ "source": {
                "kind": KIND,
                "form": "instructions",
                "baseline": true,
                "baselineIdentity": identity,
                "changes": recorded.iter().map(Change::to_json).collect::<Vec<_>>(),
            } }));
            changes.extend(recorded);
            fresh = true;
        }
    }
    let effective = effective_changes(&visible, &authority);
    let touched = touched_paths(events);
    if let Some((text, update)) = reconcile(
        homes,
        &cwd,
        &root,
        &effective,
        &touched,
        keep,
        excluded.as_ref().filter(|_| keep),
    ) {
        content.push(json!({ "type": "text", "text": text }));
        changes.extend(update);
    }
    if content.is_empty() {
        return Ok((None, preparation));
    }
    let mut source = json!({ "kind": KIND, "form": "instructions" });
    if fresh {
        source["baseline"] = true.into();
        source["baselineIdentity"] = identity.into();
    }
    source["changes"] = changes.iter().map(Change::to_json).collect();
    Ok((Some(user_message_with(content, source)), preparation))
}

/// 一个说明文件：绝对路径（只用来认同一个文件）、给模型看的路径与内容。
#[derive(Debug, Clone)]
struct File {
    absolute: PathBuf,
    display: String,
    content: String,
}

/// 消息来源里记下的一个文件的变化：`set` 新交给模型、`replace` 换了内容、`remove` 不再适用。`digest` 是内容的 SHA-1。
#[derive(Debug, Clone, PartialEq)]
struct Change {
    action: &'static str,
    scope: String,
    path: String,
    digest: Option<String>,
}

impl Change {
    fn from_json(value: &Value) -> Option<Change> {
        let action = match value["action"].as_str()? {
            "set" => "set",
            "replace" => "replace",
            "remove" => "remove",
            _ => return None,
        };
        let digest = match value.get("digest") {
            None => None,
            Some(Value::String(digest)) => Some(digest.clone()),
            Some(_) => return None,
        };
        Some(Change {
            action,
            scope: value["scope"].as_str()?.to_owned(),
            path: value["path"].as_str()?.to_owned(),
            digest,
        })
    }

    fn to_json(&self) -> Value {
        let mut value = json!({ "action": self.action, "scope": self.scope, "path": self.path });
        if let Some(digest) = &self.digest {
            value["digest"] = digest.clone().into();
        }
        value
    }

    /// 这个文件此刻在模型那里有效（交给过、没被移除）。
    fn visible(&self) -> bool {
        self.action != "remove"
    }
}

/// 模型此刻看到的各个范围的最后一次变化：会话里可见的说明消息，再加 `authority`（这一步认领的、新组的基线）。
fn effective_changes(visible: &[&Value], authority: &[Value]) -> IndexMap<String, Change> {
    let mut effective = IndexMap::new();
    for message in visible.iter().copied().chain(authority) {
        let source = &message["source"];
        if source["kind"] != KIND {
            continue;
        }
        for change in source["changes"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(Change::from_json)
        {
            // 同 JS 的 Map：更新值，位置不变
            effective.insert(change.scope.clone(), change);
        }
    }
    effective
}

/// 上一步里成功的 read、write、edit 碰到的文件（0.12 跟随工具结果记下）：取最近一次 step/start 之后的工具调用与结果，
/// 宿主重启、或这一轮在工具之后被取消时，下一步照样有。
fn touched_paths(events: &[Event]) -> Vec<String> {
    let start = events
        .iter()
        .rposition(|event| event.kind == "step/start")
        .map_or(0, |index| index + 1);
    let mut calls: HashMap<&str, String> = HashMap::new();
    let mut touched = Vec::new();
    for event in &events[start..] {
        let data = &event.data;
        match event.kind.as_str() {
            "tool/call"
                if FILE_TOUCH_TOOLS.contains(&data["name"].as_str().unwrap_or_default()) =>
            {
                let arguments = match &data["arguments"] {
                    Value::String(text) => serde_json::from_str(text).unwrap_or_default(),
                    other => other.clone(),
                };
                // read/write/edit 使用 `file_path`，documents_* 使用 `path`。
                let path = match data["name"].as_str().unwrap_or_default() {
                    "read" | "write" | "edit" => arguments["file_path"].as_str(),
                    "documents_read" | "documents_create" | "documents_update" => {
                        arguments["path"].as_str()
                    }
                    _ => None,
                };
                if let (Some(id), Some(path)) = (data["callId"].as_str(), path)
                    && !js_trim(path).is_empty()
                {
                    calls.insert(id, js_trim(path).to_owned());
                }
            }
            "tool/result" if data["message"]["isError"] == false => {
                if let Some(path) = data["message"]["toolCallId"]
                    .as_str()
                    .and_then(|id| calls.get(id))
                {
                    touched.push(path.clone());
                }
            }
            _ => {}
        }
    }
    touched
}

/// 读出的基线：渲染好的文本，读到的全部文件、其中因内容重复去掉的，与内容（哪怕截断了）进了文本的。
struct Baseline {
    text: String,
    observed: Vec<File>,
    deduped: Vec<File>,
    included: Vec<File>,
}

/// 找出并读出基线的各个文件（按路径去重，由宽到窄），去掉同组内容重复的，按预算渲染。没有文件时为 None，换基线时
/// 例外：给一份「现在没有说明」的空基线，取代模型看到的旧基线。
fn load_baseline(homes: &Homes, cwd: &Path, root: &Path, replace: bool) -> Option<Baseline> {
    let mut found: Vec<(PathBuf, String, u64)> = Vec::new();
    let mut add = |absolute: PathBuf, display: String| {
        if let Probe::Present(size) = probe(&absolute)
            && !found.iter().any(|(seen, ..)| *seen == absolute)
        {
            found.push((absolute, display, size));
        }
    };
    for home in &homes.roots {
        add(
            home.home.join(USER_GLOBAL_FILE),
            format!("{}/{USER_GLOBAL_FILE}", home.display),
        );
    }
    for dir in ancestor_chain(root, cwd) {
        for candidate in CANDIDATES {
            let path = dir.join(candidate);
            let display = project_display(root, &path);
            add(path, display);
        }
    }
    let observed: Vec<File> = found
        .into_iter()
        .filter_map(|(absolute, display, size)| {
            Some(File {
                content: read_bounded(&absolute, size)?,
                absolute,
                display,
            })
        })
        .collect();
    let mut digests: HashMap<String, HashSet<String>> = HashMap::new();
    let kept: Vec<File> = observed
        .iter()
        .filter(|file| {
            digests
                .entry(file_group(file))
                .or_default()
                .insert(sha1_hex(js_trim(&file.content)))
        })
        .cloned()
        .collect();
    if kept.is_empty() && !replace {
        return None;
    }
    let intro = match (replace, kept.is_empty()) {
        (false, _) => INTRO,
        (true, true) => EMPTY_REPLACEMENT_INTRO,
        (true, false) => REPLACEMENT_INTRO,
    };
    let rendered = render(
        &kept,
        &Style {
            intro,
            section: &|file: &File| {
                format!("Instructions from: {}\n\n{}", file.display, file.content)
            },
        },
    );
    let deduped = observed
        .iter()
        .filter(|file| !kept.iter().any(|kept| kept.absolute == file.absolute))
        .cloned()
        .collect();
    Some(Baseline {
        text: rendered.text,
        included: rendered
            .represented
            .iter()
            .map(|&index| kept[index].clone())
            .collect(),
        observed,
        deduped,
    })
}

fn baseline_changes(files: &[File]) -> IndexMap<String, Change> {
    files
        .iter()
        .map(|file| {
            let scope = display_scope(&file.display);
            let change = Change {
                action: "set",
                scope: scope.clone(),
                path: file.display.clone(),
                digest: Some(sha1_hex(&file.content)),
            };
            (scope, change)
        })
        .collect()
}

/// 对一遍要看的范围，与模型看到的比，给出变化与渲染好的文本。要看的：保留着的基线的各层（`include_baseline`）、模型
/// 看到过的文件所在目录、上一步碰到的更深的目录。同一组里有一个文件查不了时，这一组这次什么也不报，留着上次的状态。
fn reconcile(
    homes: &Homes,
    cwd: &Path,
    root: &Path,
    effective: &IndexMap<String, Change>,
    touched: &[String],
    include_baseline: bool,
    excluded: Option<&HashSet<String>>,
) -> Option<(String, Vec<Change>)> {
    let add_dir = |scopes: &mut IndexSet<String>, directory: &str| {
        for candidate in CANDIDATES {
            scopes.insert(scope_key(directory, candidate));
        }
    };
    let mut baseline_scopes = IndexSet::new();
    for directory in [USER_GLOBAL, AGENTS_GLOBAL] {
        baseline_scopes.insert(scope_key(directory, USER_GLOBAL_FILE));
    }
    for dir in ancestor_chain(root, cwd) {
        add_dir(&mut baseline_scopes, &project_directory(root, &dir));
    }
    let mut scopes = IndexSet::new();
    if include_baseline {
        scopes.extend(baseline_scopes.iter().cloned());
    }
    for scope in effective.keys() {
        if !include_baseline && baseline_scopes.contains(scope) {
            continue;
        }
        let (directory, _) = decode(scope);
        if is_user_global(directory) {
            scopes.insert(scope_key(directory, USER_GLOBAL_FILE));
        } else {
            add_dir(&mut scopes, directory);
        }
    }
    for path in touched {
        for dir in descendant_dirs(cwd, path) {
            add_dir(&mut scopes, &project_directory(root, &dir));
        }
    }

    let mut groups: IndexMap<String, Vec<String>> = IndexMap::new();
    for scope in scopes {
        groups
            .entry(group(decode(&scope).0).to_owned())
            .or_default()
            .push(scope);
    }
    let mut items: Vec<(Change, File)> = Vec::new();
    let mut seen: HashSet<PathBuf> = HashSet::new();
    let mut kept: HashMap<String, HashSet<String>> = HashMap::new();
    let removal = |scope: &str, path: &str| {
        let change = Change {
            action: "remove",
            scope: scope.to_owned(),
            path: path.to_owned(),
            digest: None,
        };
        let file = File {
            absolute: PathBuf::from(format!("removed:{scope}")),
            display: path.to_owned(),
            content: String::new(),
        };
        (change, file)
    };
    for (group, group_scopes) in &groups {
        let mut probed = Vec::new();
        for scope in group_scopes {
            if excluded
                .is_some_and(|excluded| baseline_scopes.contains(scope) && excluded.contains(scope))
            {
                if let Some(previous) = effective.get(scope).filter(|change| change.visible()) {
                    items.push(removal(scope, &previous.path));
                }
            } else {
                probed.push(scope);
            }
        }
        let start = items.len();
        let mut failed = false;
        for &scope in &probed {
            let previous = effective.get(scope).filter(|change| change.visible());
            let (absolute, display) = homes.scope_file(scope, root);
            let size = match probe(&absolute) {
                Probe::Unavailable => {
                    failed = true;
                    break;
                }
                Probe::Absent => {
                    if let Some(previous) = previous {
                        items.push(removal(scope, &previous.path));
                    }
                    continue;
                }
                Probe::Present(size) => size,
            };
            if !seen.insert(absolute.clone()) {
                continue;
            }
            let Some(content) = read_bounded(&absolute, size) else {
                failed = true;
                break;
            };
            let digest = sha1_hex(&content);
            // 与这一组里已经留下的内容相同：不再单独给，交给过的就移除
            if !kept
                .entry(group.clone())
                .or_default()
                .insert(sha1_hex(js_trim(&content)))
            {
                if let Some(previous) = previous {
                    items.push(removal(scope, &previous.path));
                }
                continue;
            }
            if previous.is_some_and(|previous| {
                previous.path == display && previous.digest.as_deref() == Some(digest.as_str())
            }) {
                continue;
            }
            let change = Change {
                action: if previous.is_some() { "replace" } else { "set" },
                scope: scope.clone(),
                path: display.clone(),
                digest: Some(digest),
            };
            items.push((
                change,
                File {
                    absolute,
                    display,
                    content,
                },
            ));
        }
        if failed {
            items.truncate(start);
            for &scope in &probed {
                seen.insert(homes.scope_file(scope, root).0);
            }
            kept.remove(group);
        }
    }
    if items.is_empty() {
        return None;
    }
    let files: Vec<File> = items.iter().map(|(_, file)| file.clone()).collect();
    let section = |file: &File| {
        items
            .iter()
            .find(|(_, item)| item.absolute == file.absolute)
            .map_or_else(String::new, |(change, _)| change_section(change, file))
    };
    let rendered = render(
        &files,
        &Style {
            intro: "",
            section: &section,
        },
    );
    let changes: Vec<Change> = items
        .iter()
        .filter(|(_, file)| {
            rendered
                .represented
                .iter()
                .any(|&index| files[index].absolute == file.absolute)
        })
        .map(|(change, _)| change.clone())
        .collect();
    if rendered.text.is_empty() || changes.is_empty() {
        return None;
    }
    Some((rendered.text, changes))
}

fn change_section(change: &Change, file: &File) -> String {
    match change.action {
        "set" => {
            let directory = display_directory(&file.display);
            let applies = if is_user_global(&directory) {
                "These user-global instructions apply to all work.".to_owned()
            } else {
                format!("These instructions apply to work under `{directory}`.")
            };
            format!(
                "Additional instructions from: {}\n\n{applies} {ADDITIONAL_GUIDANCE}\n\n{}",
                file.display, file.content
            )
        }
        "remove" => format!(
            "Instructions removed: {}\n\nThe previously loaded instructions from this file no longer apply.",
            change.path
        ),
        _ => format!(
            "Updated instructions from: {}\n\nThis file changed after it was loaded. Use the following content instead of the previously loaded instructions from this file.\n\n{}",
            change.path, file.content
        ),
    }
}

// ── 渲染与预算（0.12 的 renderInstructionContext）──────────────────────────────

struct Style<'a> {
    intro: &'a str,
    section: &'a dyn Fn(&File) -> String,
}

/// 渲染好的文本，与内容进了文本的文件（下标；截断到一字不剩的不算，本来就是空文件的算）。
struct Rendered {
    text: String,
    represented: Vec<usize>,
}

/// 按预算渲染：放得下就全给；否则从最宽的起整份略去，直到放得下；只剩最具体的一份还放不下时截断它，再不行换短的
/// 开场白；最后只给略去与截断的说明。说明文件里的 `</system-reminder>` 转义，免得仓库里的文字关掉外框。
fn render(files: &[File], style: &Style) -> Rendered {
    let full = build(files, &[], None, style);
    if full.len() <= MAX_BYTES {
        return Rendered {
            text: full,
            represented: (0..files.len()).collect(),
        };
    }
    for start in 1..files.len() {
        let omitted: Vec<&str> = files[..start]
            .iter()
            .map(|file| file.display.as_str())
            .collect();
        let text = build(&files[start..], &omitted, None, style);
        if text.len() <= MAX_BYTES {
            return Rendered {
                text,
                represented: (start..files.len()).collect(),
            };
        }
    }
    let Some(last) = files.len().checked_sub(1) else {
        return Rendered {
            text: String::new(),
            represented: Vec::new(),
        };
    };
    let most = &files[last];
    let omitted: Vec<&str> = files[..last]
        .iter()
        .map(|file| file.display.as_str())
        .collect();
    let original = most.content.len();
    let compact = Style {
        intro: COMPACT_INTRO,
        section: style.section,
    };
    for candidate in [style, &compact] {
        let truncated = truncate_to_fit(most, &omitted, candidate);
        let included = truncated.content.len();
        let text = build(
            std::slice::from_ref(&truncated),
            &omitted,
            Some((&most.display, original, included)),
            candidate,
        );
        if text.len() <= MAX_BYTES {
            return Rendered {
                text,
                represented: if included > 0 || original == 0 {
                    vec![last]
                } else {
                    Vec::new()
                },
            };
        }
    }
    let notice = escape(&marker(&omitted, Some((&most.display, original, 0))));
    let heading = escape(&format!(
        "{notice}\n\n{}",
        (style.section)(&with_content(most, 0))
    ));
    if heading.len() <= MAX_BYTES {
        return Rendered {
            text: heading,
            represented: if original == 0 {
                vec![last]
            } else {
                Vec::new()
            },
        };
    }
    Rendered {
        text: truncate_utf8(&notice, MAX_BYTES).to_owned(),
        represented: Vec::new(),
    }
}

fn build(
    files: &[File],
    omitted: &[&str],
    truncated: Option<(&str, usize, usize)>,
    style: &Style,
) -> String {
    let mut blocks = vec![marker(omitted, truncated), style.intro.to_owned()];
    blocks.extend(files.iter().map(|file| (style.section)(file)));
    blocks.retain(|block| !block.is_empty());
    format!("{OPEN}\n{}\n{CLOSE}", escape(&blocks.join("\n\n")))
}

fn marker(omitted: &[&str], truncated: Option<(&str, usize, usize)>) -> String {
    let mut parts = Vec::new();
    if !omitted.is_empty() {
        parts.push(format!("omitted {}", omitted.join(", ")));
    }
    if let Some((path, original, included)) = truncated {
        parts.push(format!(
            "truncated {path} from {original} to {included} bytes"
        ));
    }
    if parts.is_empty() {
        return String::new();
    }
    format!(
        "Workspace instruction budget {MAX_BYTES} bytes: {}",
        parts.join("; ")
    )
}

/// 截断最具体的文件到放得下为止（按字节二分，同 0.12，结果逐字一致）。
fn truncate_to_fit(file: &File, omitted: &[&str], style: &Style) -> File {
    let original = file.content.len();
    let (mut low, mut high) = (0_i64, original as i64);
    let mut best = with_content(file, 0);
    while low <= high {
        let middle = (low + high) / 2;
        let candidate = with_content(file, middle as usize);
        let text = build(
            std::slice::from_ref(&candidate),
            omitted,
            Some((&file.display, original, candidate.content.len())),
            style,
        );
        if text.len() <= MAX_BYTES {
            best = candidate;
            low = middle + 1;
        } else {
            high = middle - 1;
        }
    }
    best
}

fn with_content(file: &File, bytes: usize) -> File {
    File {
        content: truncate_utf8(&file.content, bytes).to_owned(),
        ..file.clone()
    }
}

/// 截到不超过 `max` 字节，不切开字符。
fn truncate_utf8(text: &str, max: usize) -> &str {
    if text.len() <= max {
        return text;
    }
    let mut end = max;
    while end > 0 && !text.is_char_boundary(end) {
        end -= 1;
    }
    &text[..end]
}

fn escape(body: &str) -> String {
    body.replace(CLOSE, "<\\/system-reminder>")
}

fn sha1_hex(text: &str) -> String {
    format!("{:x}", Sha1::digest(text.as_bytes()))
}

/// JS 的 `String.prototype.trim`：比 Rust 的多去 BOM（U+FEFF），不去 U+0085。
fn js_trim(text: &str) -> &str {
    text.trim_matches(|c: char| (c.is_whitespace() && c != '\u{85}') || c == '\u{feff}')
}

// ── 范围与路径 ───────────────────────────────────────────────────────────────

/// 一个候选文件的范围：所在目录（用户全局的是范围名，项目里的相对项目根，根目录是 `.`）与文件名，中间隔一个 NUL。
fn scope_key(directory: &str, candidate: &str) -> String {
    format!("{directory}\0{candidate}")
}

fn decode(scope: &str) -> (&str, &str) {
    scope.split_once('\0').unwrap_or((scope, ""))
}

fn is_user_global(directory: &str) -> bool {
    directory == USER_GLOBAL || directory == AGENTS_GLOBAL
}

/// 去重与失败同组：两个用户全局目录是一组，项目里每个目录各是一组。
fn group(directory: &str) -> &str {
    if directory == AGENTS_GLOBAL {
        USER_GLOBAL
    } else {
        directory
    }
}

fn file_group(file: &File) -> String {
    group(&display_directory(&file.display)).to_owned()
}

/// 给模型看的路径所在的范围目录。会话里记下的路径可能是 0.12 与 0.13.0 写的旧名（`$DSH_HOME`、`~/.dsh`、
/// `$DSH_AGENTS_HOME`），照旧认作用户全局的范围，否则续聊这些会话时会把它们当成项目里的文件。这些会话一直留在用户
/// 磁盘上，旧名不能删；新会话只写新名，记下的路径与现在的不同时下一步换一份内容（只多给一次）。
fn display_directory(display: &str) -> String {
    match display {
        "$FTAI_HOST_HOME/AGENTS.md" | "$DSH_HOME/AGENTS.md" | "~/.dsh/AGENTS.md" => {
            USER_GLOBAL.to_owned()
        }
        "~/.agents/AGENTS.md" | "$FTAI_AGENTS_HOME/AGENTS.md" | "$DSH_AGENTS_HOME/AGENTS.md" => {
            AGENTS_GLOBAL.to_owned()
        }
        _ => match Path::new(display).parent() {
            Some(parent) if !parent.as_os_str().is_empty() => parent.to_string_lossy().into_owned(),
            _ => ".".to_owned(),
        },
    }
}

fn display_scope(display: &str) -> String {
    let name = Path::new(display)
        .file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .unwrap_or_default();
    scope_key(&display_directory(display), &name)
}

/// 项目里的文件给模型看的路径：相对项目根；第一层撞上用户全局的范围名时前面加 `./`，免得被当成用户全局的文件。
fn project_display(root: &Path, path: &Path) -> String {
    let relative = path
        .strip_prefix(root)
        .unwrap_or(path)
        .to_string_lossy()
        .into_owned();
    let first = relative.split(['/', '\\']).next().unwrap_or_default();
    if is_user_global(first) {
        format!(".{MAIN_SEPARATOR}{relative}")
    } else {
        relative
    }
}

fn project_directory(root: &Path, dir: &Path) -> String {
    let display = project_display(root, dir);
    if display.is_empty() {
        ".".to_owned()
    } else {
        display
    }
}

/// 基线的身份：项目根相对工作目录的位置与发现、预算的各项配置（同 0.12 的 workspaceBaselineIdentity，逐字一致）。
fn identity(cwd: &Path, root: &Path) -> String {
    let depth = cwd
        .strip_prefix(root)
        .map_or(0, |relative| relative.components().count());
    let identity = json!({
        "projectRoot": vec![".."; depth].join(MAIN_SEPARATOR_STR),
        "projectRootMarkers": ROOT_MARKERS,
        "maxBytes": MAX_BYTES,
        "maxSourceBytes": MAX_SOURCE_BYTES,
        "instructionFileCandidates": &CANDIDATES[..2],
        "localInstructionFileCandidates": &CANDIDATES[2..],
    });
    identity.to_string()
}

/// 项目根到 `cwd` 的各层目录，由宽到窄（含两端）。
fn ancestor_chain(root: &Path, cwd: &Path) -> Vec<PathBuf> {
    let mut chain: Vec<PathBuf> = cwd
        .ancestors()
        .take_while(|dir| *dir != root)
        .map(Path::to_path_buf)
        .collect();
    chain.push(root.to_path_buf());
    chain.reverse();
    chain
}

/// `cwd` 与碰到的文件之间更深的各层目录（由浅到深，到文件所在的目录为止）；文件不在 `cwd` 下面时没有。
fn descendant_dirs(cwd: &Path, touched: &str) -> Vec<PathBuf> {
    let Some(dir) = normalize(&cwd.join(touched))
        .parent()
        .map(Path::to_path_buf)
    else {
        return Vec::new();
    };
    match dir.strip_prefix(cwd) {
        Ok(relative) if !relative.as_os_str().is_empty() => ancestor_chain(cwd, &dir).split_off(1),
        _ => Vec::new(),
    }
}

/// 去掉 `.` 与 `..`（node 的 path.resolve，不解析符号链接）。
fn normalize(path: &Path) -> PathBuf {
    let mut normalized = PathBuf::new();
    for component in path.components() {
        match component {
            Component::CurDir => {}
            Component::ParentDir => {
                normalized.pop();
            }
            other => normalized.push(other),
        }
    }
    normalized
}

// ── 文件 ─────────────────────────────────────────────────────────────────────

enum Probe {
    Present(u64),
    Absent,
    /// 读不到元数据（权限等）：暂时不可用，不当作没有。
    Unavailable,
}

fn is_missing(error: &io::Error) -> bool {
    matches!(
        error.kind(),
        io::ErrorKind::NotFound | io::ErrorKind::NotADirectory
    )
}

/// 说明文件在不在（跟随符号链接）；目录等不是文件的当作没有。
fn probe(path: &Path) -> Probe {
    match std::fs::metadata(path) {
        Ok(meta) if meta.is_file() => Probe::Present(meta.len()),
        Ok(_) => Probe::Absent,
        Err(error) if is_missing(&error) => Probe::Absent,
        Err(_) => Probe::Unavailable,
    }
}

/// 往上找第一个带根标记的目录，没有就是 `cwd` 本身。
fn find_project_root(cwd: &Path) -> io::Result<PathBuf> {
    for dir in cwd.ancestors() {
        for marker in ROOT_MARKERS {
            match std::fs::metadata(dir.join(marker)) {
                Ok(_) => return Ok(dir.to_path_buf()),
                Err(error) if is_missing(&error) => {}
                Err(error) => return Err(error),
            }
        }
    }
    Ok(cwd.to_path_buf())
}

/// 读一个说明文件（UTF-8，坏字节换成替换字符）；超过单个文件的上限或读不了时没有。
fn read_bounded(path: &Path, size: u64) -> Option<String> {
    if size > MAX_SOURCE_BYTES {
        return None;
    }
    let text = String::from_utf8_lossy(&std::fs::read(path).ok()?).into_owned();
    (text.len() as u64 <= MAX_SOURCE_BYTES).then_some(text)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 期望值由 0.12 的 `agent-instructions`（loadBaselineInstructions、renderAgentInstructions）在同样的文件上
    /// 算出。
    struct Fixture {
        _dir: tempfile::TempDir,
        homes: Homes,
        project: PathBuf,
        cwd: PathBuf,
    }

    fn fixture() -> Fixture {
        let dir = tempfile::tempdir().unwrap();
        let project = dir.path().join("project");
        std::fs::create_dir_all(project.join(".git")).unwrap();
        std::fs::create_dir_all(project.join("app/deep")).unwrap();
        std::fs::create_dir_all(dir.path().join("home")).unwrap();
        std::fs::write(dir.path().join("home/AGENTS.md"), "global rules\n").unwrap();
        std::fs::write(project.join("AGENTS.md"), "root rules\n").unwrap();
        // 去掉首尾空白后与 AGENTS.md 相同：只留 AGENTS.md
        std::fs::write(project.join("CLAUDE.md"), "\nroot rules\n\n").unwrap();
        std::fs::write(
            project.join("app/AGENTS.md"),
            "app rules </system-reminder> 规则",
        )
        .unwrap();
        std::fs::write(project.join("app/deep/AGENTS.md"), "deep rules").unwrap();
        Fixture {
            homes: Homes::new(&dir.path().join("home"), &dir.path().join("agents")),
            cwd: project.join("app"),
            project,
            _dir: dir,
        }
    }

    fn text_blocks(message: &Value) -> Vec<&str> {
        message["content"]
            .as_array()
            .unwrap()
            .iter()
            .map(|block| block["text"].as_str().unwrap())
            .collect()
    }

    /// 把消息当作已交给模型，记进日志。
    fn shown(events: &mut Vec<Event>, message: &Value) {
        let mut event = Event::surface("user/message", message.clone());
        event.seq = events.len() as u64;
        events.push(event);
    }

    #[test]
    fn baseline_goes_from_broad_to_specific_and_keeps_one_of_duplicates() {
        let f = fixture();
        let (message, preparation) = compose(&f.homes, &f.cwd, &[], &[], None).unwrap();
        let message = message.unwrap();
        assert_eq!(
            text_blocks(&message),
            [
                "<system-reminder>\nThe following workspace instructions may be relevant to your work. Use them as guidance when applicable. More specific instructions take precedence over broader ones. They do not override system, developer, or direct user instructions.\n\nInstructions from: $FTAI_HOST_HOME/AGENTS.md\n\nglobal rules\n\n\nInstructions from: AGENTS.md\n\nroot rules\n\n\nInstructions from: app/AGENTS.md\n\napp rules <\\/system-reminder> 规则\n</system-reminder>"
            ]
        );
        assert_eq!(
            message["source"],
            json!({
                "kind": "agent-instructions",
                "form": "instructions",
                "baseline": true,
                "baselineIdentity": "{\"projectRoot\":\"..\",\"projectRootMarkers\":[\".git\"],\"maxBytes\":65536,\"maxSourceBytes\":1048576,\"instructionFileCandidates\":[\"AGENTS.md\",\"CLAUDE.md\"],\"localInstructionFileCandidates\":[\"AGENTS.local.md\",\"CLAUDE.local.md\"]}",
                "changes": [
                    { "action": "set", "scope": "user-global\0AGENTS.md", "path": "$FTAI_HOST_HOME/AGENTS.md", "digest": sha1_hex("global rules\n") },
                    { "action": "set", "scope": ".\0AGENTS.md", "path": "AGENTS.md", "digest": sha1_hex("root rules\n") },
                    { "action": "set", "scope": "app\0AGENTS.md", "path": "app/AGENTS.md", "digest": sha1_hex("app rules </system-reminder> 规则") },
                ],
            })
        );
        assert_eq!(message["role"], "user");
        assert!(preparation.unwrap().excluded.is_empty());
    }

    #[test]
    fn later_steps_report_only_changes() {
        let f = fixture();
        let mut events = Vec::new();
        let (baseline, preparation) = compose(&f.homes, &f.cwd, &events, &[], None).unwrap();
        shown(&mut events, &baseline.unwrap());
        let preparation = preparation.unwrap();
        let next = |events: &[Event]| {
            compose(&f.homes, &f.cwd, events, &[], Some(&preparation))
                .unwrap()
                .0
        };
        assert_eq!(next(&events), None);
        // 宿主重启后（没有算过的基线）重新读一遍，基线还对得上就不再给
        let (again, restored) = compose(&f.homes, &f.cwd, &events, &[], None).unwrap();
        assert_eq!(again, None);
        assert!(restored.is_some());

        std::fs::write(f.cwd.join("AGENTS.md"), "app rules v2").unwrap();
        let updated = next(&events).unwrap();
        assert_eq!(
            text_blocks(&updated),
            [
                "<system-reminder>\nUpdated instructions from: app/AGENTS.md\n\nThis file changed after it was loaded. Use the following content instead of the previously loaded instructions from this file.\n\napp rules v2\n</system-reminder>"
            ]
        );
        assert_eq!(
            updated["source"],
            json!({ "kind": "agent-instructions", "form": "instructions", "changes": [
                { "action": "replace", "scope": "app\0AGENTS.md", "path": "app/AGENTS.md", "digest": sha1_hex("app rules v2") },
            ] })
        );
        shown(&mut events, &updated);
        assert_eq!(next(&events), None);

        // 根目录的 AGENTS.md 没了：移除它，原先因内容重复没给的 CLAUDE.md 补上
        std::fs::remove_file(f.project.join("AGENTS.md")).unwrap();
        let removed = next(&events).unwrap();
        assert_eq!(
            text_blocks(&removed),
            [
                "<system-reminder>\nInstructions removed: AGENTS.md\n\nThe previously loaded instructions from this file no longer apply.\n\nAdditional instructions from: CLAUDE.md\n\nThese instructions apply to work under `.`. Use them as guidance when relevant; more specific instructions take precedence. They do not override system, developer, or direct user instructions.\n\n\nroot rules\n\n\n</system-reminder>"
            ]
        );
        assert_eq!(
            removed["source"]["changes"],
            json!([
                { "action": "remove", "scope": ".\0AGENTS.md", "path": "AGENTS.md" },
                { "action": "set", "scope": ".\0CLAUDE.md", "path": "CLAUDE.md", "digest": sha1_hex("\nroot rules\n\n") },
            ])
        );
    }

    /// 0.12 与 0.13.0 写下的会话里，用户全局说明的路径是旧名：续聊时仍算用户全局的那一份，只换成新名再给一次，
    /// 不当成项目里的文件，也不报移除。
    #[test]
    fn legacy_user_global_paths_are_replaced_once() {
        let f = fixture();
        let (baseline, preparation) = compose(&f.homes, &f.cwd, &[], &[], None).unwrap();
        let legacy: Value = serde_json::from_str(
            &serde_json::to_string(&baseline.unwrap())
                .unwrap()
                .replace("$FTAI_HOST_HOME/AGENTS.md", "$DSH_HOME/AGENTS.md"),
        )
        .unwrap();
        let mut events = Vec::new();
        shown(&mut events, &legacy);
        let preparation = preparation.unwrap();
        let next = |events: &[Event]| {
            compose(&f.homes, &f.cwd, events, &[], Some(&preparation))
                .unwrap()
                .0
        };
        let renamed = next(&events).unwrap();
        assert_eq!(
            renamed["source"]["changes"],
            json!([
                { "action": "replace", "scope": "user-global\0AGENTS.md", "path": "$FTAI_HOST_HOME/AGENTS.md", "digest": sha1_hex("global rules\n") },
            ])
        );
        shown(&mut events, &renamed);
        assert_eq!(next(&events), None);
    }

    #[test]
    fn files_touched_in_the_last_step_reveal_deeper_instructions() {
        let f = fixture();
        let mut events = Vec::new();
        let (baseline, preparation) = compose(&f.homes, &f.cwd, &events, &[], None).unwrap();
        shown(&mut events, &baseline.unwrap());
        let call = |id: &str, name: &str, path: &str| {
            Event::new(
                "tool/call",
                json!({ "callId": id, "name": name, "arguments": json!({ "file_path": path }).to_string() }),
            )
        };
        let result = |id: &str, error: bool| {
            Event::surface(
                "tool/result",
                json!({ "message": { "toolCallId": id, "isError": error } }),
            )
        };
        events.push(Event::new("step/start", json!({ "step": 1 })));
        // 更早一步碰到的已经投影过
        events.push(call("old", "read", "deep/old.txt"));
        events.push(result("old", false));
        events.push(Event::new("step/start", json!({ "step": 2 })));
        events.push(call("failed", "read", "deep/missing.txt"));
        events.push(result("failed", true));
        events.push(call("bash", "bash", "deep/x.txt"));
        events.push(result("bash", false));
        let next = |events: &[Event]| {
            compose(&f.homes, &f.cwd, events, &[], preparation.as_ref())
                .unwrap()
                .0
        };
        assert_eq!(next(&events), None);

        events.push(call("read", "read", " deep/x.txt "));
        events.push(result("read", false));
        let found = next(&events).unwrap();
        assert_eq!(
            text_blocks(&found),
            [
                "<system-reminder>\nAdditional instructions from: app/deep/AGENTS.md\n\nThese instructions apply to work under `app/deep`. Use them as guidance when relevant; more specific instructions take precedence. They do not override system, developer, or direct user instructions.\n\ndeep rules\n</system-reminder>"
            ]
        );
        assert_eq!(
            found["source"]["changes"],
            json!([{ "action": "set", "scope": "app/deep\0AGENTS.md", "path": "app/deep/AGENTS.md", "digest": sha1_hex("deep rules") }])
        );
        // 交给模型之后，它所在的目录每步都对一次
        shown(&mut events, &found);
        events.push(Event::new("step/start", json!({ "step": 3 })));
        assert_eq!(next(&events), None);
        std::fs::remove_file(f.cwd.join("deep/AGENTS.md")).unwrap();
        assert_eq!(
            next(&events).unwrap()["source"]["changes"],
            json!([{ "action": "remove", "scope": "app/deep\0AGENTS.md", "path": "app/deep/AGENTS.md" }])
        );
    }

    #[test]
    fn documents_tools_touching_files_reveal_deeper_instructions() {
        for tool in ["documents_read", "documents_create", "documents_update"] {
            let f = fixture();
            let mut events = Vec::new();
            let (baseline, preparation) = compose(&f.homes, &f.cwd, &events, &[], None).unwrap();
            shown(&mut events, &baseline.unwrap());
            events.push(Event::new("step/start", json!({ "step": 1 })));
            events.push(Event::new(
                "tool/call",
                json!({ "callId": "doc1", "name": tool, "arguments": json!({ "path": "deep/report.docx" }).to_string() }),
            ));
            events.push(Event::surface(
                "tool/result",
                json!({ "message": { "toolCallId": "doc1", "isError": false } }),
            ));
            let found = compose(&f.homes, &f.cwd, &events, &[], preparation.as_ref())
                .unwrap()
                .0
                .expect(tool);
            assert_eq!(
                found["source"]["changes"],
                json!([{ "action": "set", "scope": "app/deep\0AGENTS.md", "path": "app/deep/AGENTS.md", "digest": sha1_hex("deep rules") }]),
                "{tool}"
            );
        }
    }

    #[test]
    fn a_baseline_with_another_identity_is_replaced() {
        let f = fixture();
        let mut events = Vec::new();
        let stale = user_message_with(
            vec![json!({ "type": "text", "text": "old" })],
            json!({ "kind": "agent-instructions", "form": "instructions", "baseline": true, "baselineIdentity": "other", "changes": [
                { "action": "set", "scope": "gone\0AGENTS.md", "path": "gone/AGENTS.md", "digest": "x" },
                { "action": "set", "scope": ".\0AGENTS.md", "path": "AGENTS.md", "digest": "y" },
            ] }),
        );
        shown(&mut events, &stale);
        let message = compose(&f.homes, &f.cwd, &events, &[], None)
            .unwrap()
            .0
            .unwrap();
        assert!(text_blocks(&message)[0].starts_with(
            "<system-reminder>\nThese complete workspace instructions replace all earlier workspace instructions. The following"
        ));
        assert!(!REPLACEMENT_INTRO.to_ascii_lowercase().contains("baseline"));
        assert!(
            !EMPTY_REPLACEMENT_INTRO
                .to_ascii_lowercase()
                .contains("baseline")
        );
        let changes = message["source"]["changes"].as_array().unwrap();
        assert_eq!(
            changes[0],
            json!({ "action": "remove", "scope": "gone\0AGENTS.md", "path": "gone/AGENTS.md" })
        );
        assert_eq!(changes.len(), 4);
        assert_eq!(message["source"]["baseline"], true);
    }

    #[test]
    fn budget_omits_broad_files_before_truncating_the_most_specific() {
        let file = |display: &str, content: String| File {
            absolute: PathBuf::from(format!("/p/{display}")),
            display: display.to_owned(),
            content,
        };
        let style = Style {
            intro: INTRO,
            section: &|file: &File| {
                format!("Instructions from: {}\n\n{}", file.display, file.content)
            },
        };
        let broad = file("AGENTS.md", "a".repeat(40_000));
        let omitted = render(
            &[broad.clone(), file("app/AGENTS.md", "规则".repeat(5_000))],
            &style,
        );
        assert_eq!(
            (
                omitted.text.len(),
                sha1_hex(&omitted.text).as_str(),
                omitted.represented
            ),
            (30_369, "0e3fa19357e3eb29f3cf50af1844d389b73b54aa", vec![1])
        );
        let truncated = render(
            &[broad, file("app/AGENTS.md", "规则".repeat(12_000))],
            &style,
        );
        assert_eq!(
            (
                truncated.text.len(),
                sha1_hex(&truncated.text).as_str(),
                truncated.represented
            ),
            (65_535, "37b08f511e13c786869e7761bbca1a02b0013f72", vec![1])
        );
        assert!(
            truncated
                .text
                .contains("omitted AGENTS.md; truncated app/AGENTS.md from 72000 to 65115 bytes")
        );
    }
}
