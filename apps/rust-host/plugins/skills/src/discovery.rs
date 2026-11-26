//! 去哪里找 Skill、怎么扫一个目录（照 0.12 的 discovery.ts，目录照旧版 `core-skills/src/loader.rs` 的 `skill_roots`）：
//! - 项目：从工作目录往上到项目根（最近的 `.git`），每一级的 `.ftai/skills` 与 `.agents/skills`，越靠近工作目录越优先；
//! - 用户：`$FTAI_HOME/skills`（用户写的与从界面装的），`~/.agents/skills`（旧版改安装位置之前装的，仍然加载）；
//! - 能力包：packs 插件登记的各能力包的 Skill 目录，按能力包 id 排序；
//! - 内置：应用自带的 Skill 目录。
//!
//! 插件注册的 Skill 不在目录里，排在项目的之后、用户的之前（同 0.12 的 `RUNTIME_RANK`，见 lib.rs 的 `scan`）。
//! 同名时排在前面的优先。只认根目录下一层的 `<目录>/SKILL.md`，跳过隐藏条目；能力包清单里给的目录本身也可以就是一个
//! Skill。一个条目读不了只跳过它自己并记成问题（0.12 的 `skill-filesystem` 会让整个目录提供方失败，所有 Skill 一起消失）。

use std::path::{Component, Path, PathBuf};
use std::sync::Arc;

use ftai_ext::{SkillInvocationPolicy, SkillRegistration};

use crate::parse::{LoadedSkill, SKILL_DOCUMENT, SkillDocument, is_absent, load_skill};
use crate::types::{Invocation, SkillIssue, SkillIssueCode, SkillScope};

/// 能力包交来的 Skill（由 packs 插件登记）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PackSkills {
    /// 能力包 id（`<名字>@<命名空间>`）。
    pub pack: String,
    /// 能力包的根目录（真实路径）；开关键里的相对路径相对它。
    pub root: PathBuf,
    /// 清单给的 Skill 目录：本身是一个 Skill，或其下一层是 Skill。
    pub paths: Vec<PathBuf>,
    /// 能力包开着：关着的 Skill 只列出，不交给模型，也不盖住同名的。
    pub enabled: bool,
}

/// 一个 Skill 目录所属的能力包。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PackRef {
    pub pack: String,
    pub root: PathBuf,
    pub enabled: bool,
}

/// 一个 Skill 目录。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SkillRoot {
    pub path: PathBuf,
    pub scope: SkillScope,
    pub pack: Option<PackRef>,
}

/// 用户与内置的目录。
#[derive(Debug, Clone)]
pub struct SkillHomes {
    pub ftai_home: PathBuf,
    pub agents_home: PathBuf,
    /// 应用自带的 Skill；没有时不列内置的。
    pub builtin_dir: Option<PathBuf>,
}

/// 扫到的 Skill，带着它所在的目录。
#[derive(Debug, Clone)]
pub struct ScannedSkill {
    pub skill: LoadedSkill,
    pub root: SkillRoot,
    /// 插件注册的（没有目录，正文在注册里）；目录里扫到的为 None。
    pub registered: Option<Arc<RegisteredSkill>>,
}

/// 插件注册的 Skill（`ctx.skills.register`）。只在内存里，随注册撤销；开关记在 `skills.json`，按 [`RegisteredSkill::id`]。
#[derive(Debug, Clone, PartialEq)]
pub struct RegisteredSkill {
    /// 注册它的插件。
    pub owner: String,
    pub skill: SkillRegistration,
}

impl RegisteredSkill {
    /// 开关的键：插件名与 Skill 名，重新注册（如插件进程重启）之后不变。
    pub fn id(&self) -> String {
        format!("plugin:{}/{}", self.owner, self.skill.name)
    }

    /// 与目录里扫到的 Skill 同形，一起比较优先级与开关。
    pub fn scanned(self: &Arc<RegisteredSkill>) -> ScannedSkill {
        let skill = &self.skill;
        let invocation = skill.invocation.unwrap_or(SkillInvocationPolicy {
            model_invocable: true,
            user_invocable: true,
        });
        ScannedSkill {
            skill: LoadedSkill {
                document: SkillDocument {
                    name: skill.name.clone(),
                    description: skill.description.clone(),
                    when_to_use: skill.when_to_use.clone(),
                    short_description: None,
                    invocation: Invocation {
                        model_invocable: invocation.model_invocable,
                        user_invocable: invocation.user_invocable,
                    },
                    metadata: skill.metadata.clone(),
                    content: skill.content.clone(),
                },
                path: PathBuf::from(skill.path.clone().unwrap_or_else(|| self.id())),
                directory: PathBuf::new(),
                display_name: None,
            },
            root: SkillRoot {
                path: PathBuf::new(),
                scope: SkillScope::Plugin,
                pack: None,
            },
            registered: Some(self.clone()),
        }
    }
}

#[derive(Debug, Default)]
pub struct RootScan {
    pub skills: Vec<ScannedSkill>,
    pub issues: Vec<SkillIssue>,
}

/// 用户自己的两个目录（安装、卸载也只认它们）。
pub fn user_skill_dirs(homes: &SkillHomes) -> [PathBuf; 2] {
    [
        homes.ftai_home.join("skills"),
        homes.agents_home.join("skills"),
    ]
}

/// 按字面整理路径（同 Node 的 `path.resolve` 对绝对路径的处理：去掉 `.`、按 `..` 回退）。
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

/// 从 `cwd` 往上找最近的 `.git` 所在目录；找不到时就是 `cwd`（同 0.12 与旧版）。
fn find_project_root(cwd: &Path) -> PathBuf {
    cwd.ancestors()
        .find(|dir| dir.join(".git").exists())
        .unwrap_or(cwd)
        .to_path_buf()
}

/// 按优先级排好的 Skill 目录；`packs` 已按能力包 id 排好，`cwd` 不给时没有项目里的 Skill。
pub fn skill_roots(homes: &SkillHomes, packs: &[PackSkills], cwd: Option<&Path>) -> Vec<SkillRoot> {
    let user = user_skill_dirs(homes);
    let root = |path: PathBuf, scope: SkillScope| SkillRoot {
        path,
        scope,
        pack: None,
    };
    let mut roots = Vec::new();
    if let Some(cwd) = cwd {
        let start = normalize(cwd);
        let project_root = find_project_root(&start);
        for dir in start.ancestors() {
            for path in [
                dir.join(".ftai").join("skills"),
                dir.join(".agents").join("skills"),
            ] {
                // 工作目录在主目录（或其下没有 .git）时，`~/.ftai/skills` 与 `~/.agents/skills` 是用户目录，不当作项目里的
                if !user.contains(&path) {
                    roots.push(root(path, SkillScope::Repo));
                }
            }
            if dir == project_root {
                break;
            }
        }
    }
    roots.extend(user.into_iter().map(|path| root(path, SkillScope::User)));
    for pack in packs {
        let owner = PackRef {
            pack: pack.pack.clone(),
            root: pack.root.clone(),
            enabled: pack.enabled,
        };
        roots.extend(pack.paths.iter().map(|path| SkillRoot {
            path: path.clone(),
            scope: SkillScope::Pack,
            pack: Some(owner.clone()),
        }));
    }
    if let Some(builtin) = &homes.builtin_dir {
        roots.push(root(builtin.clone(), SkillScope::System));
    }
    roots
}

fn issue(path: &Path, code: SkillIssueCode, detail: Option<String>) -> SkillIssue {
    SkillIssue {
        path: path.to_string_lossy().into_owned(),
        code,
        detail,
    }
}

/// 读一个目录里的 Skill；没有 SKILL.md 时为 None，读不出来时记成问题。
fn load_entry(
    root: &SkillRoot,
    directory: &Path,
    issues: &mut Vec<SkillIssue>,
) -> Option<ScannedSkill> {
    match load_skill(directory) {
        Ok(skill) => skill.map(|skill| ScannedSkill {
            skill,
            root: root.clone(),
            registered: None,
        }),
        Err(error) => {
            issues.push(issue(
                &directory.join(SKILL_DOCUMENT),
                error.code,
                error.detail,
            ));
            None
        }
    }
}

/// 目录名的排序：近似 0.12 的 `localeCompare`（先不分大小写，再按原样）。
fn compare_names(left: &str, right: &str) -> std::cmp::Ordering {
    left.to_lowercase()
        .cmp(&right.to_lowercase())
        .then_with(|| left.cmp(right))
}

/// 扫一个目录下的 Skill：读出的 Skill（按目录名排序）与读不出来的条目；目录不存在时都为空。
pub fn scan_root(root: &SkillRoot) -> RootScan {
    let mut scan = RootScan::default();
    if root.scope == SkillScope::Pack
        && let Some(skill) = load_entry(root, &root.path, &mut scan.issues)
    {
        scan.skills.push(skill);
        return scan;
    }
    let entries = match std::fs::read_dir(&root.path) {
        Ok(entries) => entries,
        Err(error) if is_absent(&error) => return scan,
        Err(error) => {
            scan.issues.push(issue(
                &root.path,
                SkillIssueCode::Unreadable,
                Some(error.to_string()),
            ));
            return scan;
        }
    };
    let mut entries: Vec<_> = entries.filter_map(Result::ok).collect();
    entries.sort_by(|left, right| {
        compare_names(
            &left.file_name().to_string_lossy(),
            &right.file_name().to_string_lossy(),
        )
    });
    for entry in entries {
        // 隐藏条目：旧版写内置 Skill 的 `.system`、安装时的暂存目录等
        if entry.file_name().to_string_lossy().starts_with('.') {
            continue;
        }
        let directory = entry.path();
        let is_directory = match entry.file_type() {
            Ok(kind) if kind.is_dir() => true,
            // 链接跟到目标，跟不过去（坏链接、循环链接）记成问题
            Ok(kind) if kind.is_symlink() => match std::fs::metadata(&directory) {
                Ok(info) => info.is_dir(),
                Err(error) => {
                    scan.issues.push(issue(
                        &directory,
                        SkillIssueCode::Unreadable,
                        Some(error.to_string()),
                    ));
                    false
                }
            },
            _ => false,
        };
        if is_directory && let Some(skill) = load_entry(root, &directory, &mut scan.issues) {
            scan.skills.push(skill);
        }
    }
    scan
}
