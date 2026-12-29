//! 旧版 `config.toml` 里新版各插件接管的设置（同 0.12 导入器的 `import-config.ts`）。
//! 都经插件自己的方法写（插件独占各自的配置文件，导入器不直接写文件）：
//! - `features.memories = false` → 关掉记忆。没写或开着的不写：新版默认开。
//! - `[plugins."<id>"]` → 关掉旧版不加载的能力包：内置的（`@builtin`）旧版没有这一节也加载，只有写了 `enabled = false` 才算
//!   关掉；其余旧版只加载有这一节且开着的。
//! - `[[skills.config]]` → 关掉的 Skill：按旧版的规则依次应用（后写的同一选择器覆盖先写的；按名字的展开成所有同名的 Skill），
//!   旧路径换成新版的 id（内置的 `builtin:<名字>`，能力包里的 `pack:<能力包 id>/<目录>`）。
//! - `[mcp_servers.<名字>]` → 添加 MCP 服务器，新版不认的字段去掉；明文令牌、远程环境变量的不导入。
//!   新版里已有同名的另一个服务器时就此了结，用户之后删掉它也不补进来。
//!
//! 能力包与 Skill 各只有一个单元：新版装的能力包与 Skill 同样放在 `$FTAI_HOME` 下，旧配置里自然没有它们那一节，按一次次重算的
//! 话会把用户后来在新版里装的关掉。做完一次就以新版为准。MCP 服务器按名字各一个单元。
//!
//! 新版不导入、只在报告里列出的（`config` 一类，存在时各记一项跳过，每一轮重新判断，内容不读）：
//! - 钩子（`hooks.json`、`config.toml` 的 `[hooks]`）：旧版桌面端从未执行过，新版也不执行；
//! - profile（`<name>.config.toml`）：只在命令行选中时生效，桌面端没用过；
//! - 能力包自带 MCP 服务器的单项设置（`plugins.<id>.mcp_servers`）：mcp 插件还没有写这几项的方法，等有样本再做；
//! - 本地项目里的项目配置（`<项目目录>/.ftai/config.toml`）。

use std::sync::Arc;

use indexmap::{IndexMap, IndexSet};
use serde_json::{Map, Value};
use tokio::sync::OnceCell;

use crate::errors::ImportError;
use crate::legacy::config_toml::read_legacy_config;
use crate::legacy::js::str_of;
use crate::legacy::session_list::read_legacy_projects;
use crate::legacy_files::LegacyFiles;
use crate::runner::{ImportStep, ImportUnit, UnitOutcome};
use crate::targets::{Mcp, Memory, Packs, Skills};

type Config = Arc<Map<String, Value>>;

/// 导入 `config.toml` 用到的宿主服务。
#[derive(Clone)]
pub struct ConfigTarget {
    pub memory: Arc<dyn Memory>,
    pub packs: Arc<dyn Packs>,
    pub skills: Arc<dyn Skills>,
    pub mcp: Arc<dyn Mcp>,
    /// 旧版的 `FTAI_HOME`：旧 Skill 路径换成新 id 时认内置与能力包目录。
    pub ftai_home: String,
}

/// TOML 的表（转成 JSON 后是对象；日期时间转成了字符串，不是表）。
fn table<'a>(value: Option<&'a Value>) -> Option<&'a Map<String, Value>> {
    value.and_then(Value::as_object)
}

/// 表里的一项。
fn field<'a>(value: Option<&'a Value>, key: &str) -> Option<&'a Value> {
    table(value)?.get(key)
}

/// 旧版关掉的能力包：新版列出的已装能力包里，按旧版的加载规则不加载的。
async fn disable_packs(target: &ConfigTarget, config: &Config) -> Result<UnitOutcome, ImportError> {
    let sections = config.get("plugins");
    for pack in target.packs.list().await? {
        let enabled = field(field(sections, &pack.id), "enabled");
        let off = if pack.namespace == "builtin" {
            enabled == Some(&Value::Bool(false))
        } else {
            enabled != Some(&Value::Bool(true))
        };
        if off {
            target.packs.set_enabled(&pack.id, false).await?;
        }
    }
    Ok(UnitOutcome::done())
}

/// 旧 Skill 路径（`SKILL.md` 的绝对路径）对应的新版 id：旧版内置的在 `skills/.system/<名字>/` 下，能力包里的在
/// `plugins/cache/<命名空间>/<名字>/<版本>/` 下；其余（用户自己的）就是路径本身。
pub fn skill_id_of(ftai_home: &str, path: &str) -> String {
    let home = ftai_home.trim_end_matches(['/', '\\']);
    let parts: Vec<&str> = path
        .strip_prefix(home)
        .and_then(|rest| rest.strip_prefix(['/', '\\']))
        .map(|rest| rest.split(['/', '\\']).collect())
        .unwrap_or_default();
    match parts.as_slice() {
        ["skills", ".system", name, "SKILL.md"] => format!("builtin:{name}"),
        ["plugins", "cache", namespace, name, _version, rest @ ..]
            if rest.last() == Some(&"SKILL.md") =>
        {
            let directory = rest[..rest.len() - 1].join("/");
            let directory = if directory.is_empty() {
                "."
            } else {
                &directory
            };
            format!("pack:{name}@{namespace}/{directory}")
        }
        _ => path.to_owned(),
    }
}

/// `[[skills.config]]` 的一条：按路径还是按名字选中 Skill。
enum Selector {
    Path(String),
    Name(String),
}

/// 按旧版的规则算出关掉的 Skill，只关新版里列得出的。
async fn disable_skills(
    target: &ConfigTarget,
    config: &Config,
) -> Result<UnitOutcome, ImportError> {
    let mut rules: IndexMap<String, (Selector, bool)> = IndexMap::new();
    let entries = field(config.get("skills"), "config").and_then(Value::as_array);
    for entry in entries.into_iter().flatten() {
        let Some(entry) = entry.as_object() else {
            continue;
        };
        let Some(enabled) = entry.get("enabled").and_then(Value::as_bool) else {
            continue;
        };
        let (key, selector) = match (
            entry.get("path").and_then(Value::as_str),
            entry.get("name").and_then(Value::as_str),
        ) {
            (Some(path), _) => (format!("path:{path}"), Selector::Path(path.to_owned())),
            (None, Some(name)) => (format!("name:{name}"), Selector::Name(name.to_owned())),
            (None, None) => continue,
        };
        // 同一个选择器后写的覆盖先写的，并排到最后（旧版 `skill_config_rules_from_stack`）
        rules.shift_remove(&key);
        rules.insert(key, (selector, enabled));
    }
    if rules.is_empty() {
        return Ok(UnitOutcome::done());
    }
    let skills = target.skills.list().await;
    let mut disabled: IndexSet<String> = IndexSet::new();
    for (selector, enabled) in rules.values() {
        let ids: Vec<String> = match selector {
            Selector::Path(path) => vec![skill_id_of(&target.ftai_home, path)],
            Selector::Name(name) => skills
                .iter()
                .filter(|skill| &skill.name == name)
                .map(|skill| skill.id.clone())
                .collect(),
        };
        for id in ids {
            if *enabled {
                disabled.shift_remove(&id);
            } else {
                disabled.insert(id);
            }
        }
    }
    for id in disabled {
        if skills.iter().any(|skill| skill.id == id) {
            target.skills.set_enabled(&id, false).await?;
        }
    }
    Ok(UnitOutcome::done())
}

/// 新版不认、旧版接受的字段：托管环境、启动失败即报错、并行调用，以及早期写法里的服务器名。
const DROPPED_MCP_FIELDS: [&str; 4] = [
    "environment_id",
    "required",
    "supports_parallel_tool_calls",
    "name",
];

fn valid_server_name(name: &str) -> bool {
    !name.is_empty()
        && name
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'-')
}

/// 新版里已有同名的另一个服务器。
const MCP_SERVER_SET: &str = "mcp-server-exists";

async fn add_mcp_server(
    target: &ConfigTarget,
    name: &str,
    value: &Value,
) -> Result<UnitOutcome, ImportError> {
    if !valid_server_name(name) {
        return Ok(UnitOutcome::skipped("mcp-name-invalid"));
    }
    let Some(value) = value.as_object() else {
        return Ok(UnitOutcome::skipped("mcp-config-invalid"));
    };
    // 明文令牌新版不存（只引用环境变量名）；remote 来源的环境变量只对远程主机有意义，远程环境不迁移
    if value.contains_key("bearer_token") {
        return Ok(UnitOutcome::skipped("mcp-plaintext-token"));
    }
    let remote_env = value
        .get("env_vars")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(Value::as_object)
        .any(|item| item.get("source").is_some_and(|source| source != "local"));
    if remote_env {
        return Ok(UnitOutcome::skipped("mcp-remote-env"));
    }
    let config: Map<String, Value> = value
        .iter()
        .filter(|(key, _)| !DROPPED_MCP_FIELDS.contains(&key.as_str()))
        .map(|(key, value)| (key.clone(), value.clone()))
        .collect();
    // 用户的服务器：能力包自带的、插件登记的不算
    let existing = target.mcp.list().await?.into_iter().find(|server| {
        server.get("pack").is_none()
            && server.get("provider").is_none()
            && str_of(server, "name") == Some(name)
    });
    if let Some(existing) = existing {
        // 上次加了还没记台账就退出了，或用户在新版里先加了同名的：同一个服务器算完成，不同的不覆盖
        let current = &existing["config"];
        let args =
            |config: Option<&Value>| config.cloned().unwrap_or_else(|| Value::Array(Vec::new()));
        let same = current.get("command") == config.get("command")
            && current.get("url") == config.get("url")
            && args(current.get("args")) == args(config.get("args"));
        return Ok(if same {
            UnitOutcome::done()
        } else {
            UnitOutcome::skipped(MCP_SERVER_SET)
        });
    }
    match target.mcp.add(name, &Value::Object(config)).await {
        Ok(()) => Ok(UnitOutcome::done()),
        Err(error) if error.code == "ftai-mcp/invalid-config" => {
            Ok(UnitOutcome::skipped("mcp-config-invalid"))
        }
        Err(error) => Err(error.into()),
    }
}

const PROFILE_SUFFIX: &str = ".config.toml";

/// 存在时只记一项跳过的单元。
fn unsupported(key: String, reason: &'static str, label: Option<String>) -> ImportUnit {
    let unit = ImportUnit::new(
        key,
        move |_| async move { Ok(UnitOutcome::skipped(reason)) },
    );
    match label {
        Some(label) => unit.with_label(label),
        None => unit,
    }
}

/// 新版不导入、只在报告里列出的几样旧配置（见文件头），存在的各一项。
async fn unsupported_config(
    legacy: &LegacyFiles,
    config: Option<&Config>,
) -> Result<Vec<ImportUnit>, ImportError> {
    let config = config.map(|config| config.as_ref());
    let mut units = Vec::new();
    let entries = legacy.list("").await?;
    if entries.iter().any(|entry| entry == "hooks.json")
        || table(config.and_then(|config| config.get("hooks"))).is_some()
    {
        units.push(unsupported("hooks".into(), "hooks-unsupported", None));
    }
    let mut profiles: Vec<&String> = entries
        .iter()
        .filter(|entry| entry.ends_with(PROFILE_SUFFIX) && entry.len() > PROFILE_SUFFIX.len())
        .collect();
    // 同 JS 的默认排序：按 UTF-16 码元
    profiles.sort_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));
    for name in profiles {
        let profile = &name[..name.len() - PROFILE_SUFFIX.len()];
        units.push(unsupported(
            format!("profile:{profile}"),
            "profile-unsupported",
            Some(name.clone()),
        ));
    }
    for (id, section) in table(config.and_then(|config| config.get("plugins")))
        .into_iter()
        .flatten()
    {
        if table(field(Some(section), "mcp_servers")).is_some_and(|servers| !servers.is_empty()) {
            units.push(unsupported(
                format!("pack-mcp:{id}"),
                "pack-mcp-unsupported",
                Some(id.clone()),
            ));
        }
    }
    for project in read_legacy_projects(legacy).await? {
        let Some(folder) = str_of(&project, "folderPath") else {
            continue;
        };
        if project.get("remote").is_some() || !legacy.project_config_exists(folder).await? {
            continue;
        }
        let name = str_of(&project, "name").unwrap_or("");
        let label = if name.is_empty() { folder } else { name };
        units.push(unsupported(
            format!("project-config:{}", str_of(&project, "id").unwrap_or("")),
            "project-config-unsupported",
            Some(label.to_owned()),
        ));
    }
    Ok(units)
}

/// 几类共用一次读取（每一轮重新读）；读不了时每一类都记为读不了。
#[derive(Clone)]
struct SharedConfig {
    legacy: Arc<LegacyFiles>,
    value: Arc<OnceCell<Result<Option<Config>, ImportError>>>,
}

impl SharedConfig {
    async fn get(&self) -> Result<Option<Config>, ImportError> {
        self.value
            .get_or_init(|| async {
                read_legacy_config(&self.legacy)
                    .await
                    .map(|config| config.map(Arc::new))
            })
            .await
            .clone()
    }
}

/// 读到 `config.toml` 才有单元的一类。
fn step<F>(kind: &str, config: &SharedConfig, target: &ConfigTarget, units: F) -> ImportStep
where
    F: Fn(&Config, &ConfigTarget) -> Vec<ImportUnit> + Send + Sync + 'static,
{
    let (config, target, units) = (config.clone(), target.clone(), Arc::new(units));
    ImportStep::new(kind, move |_signal, _recorded| {
        let (config, target, units) = (config.clone(), target.clone(), units.clone());
        async move {
            Ok(match config.get().await? {
                Some(value) => units(&value, &target),
                None => Vec::new(),
            })
        }
    })
}

/// `config.toml` 的几类，按执行顺序：记忆、能力包（Skill 的开关认能力包里的 Skill）、Skill、MCP 服务器，最后是只在报告里列出的
/// 几样（`config`）。
pub fn config_steps(legacy: Arc<LegacyFiles>, target: ConfigTarget) -> Vec<ImportStep> {
    let config = SharedConfig {
        legacy: legacy.clone(),
        value: Arc::new(OnceCell::new()),
    };
    let unsupported = {
        let config = config.clone();
        ImportStep::new("config", move |_signal, _recorded| {
            let (config, legacy) = (config.clone(), legacy.clone());
            async move { unsupported_config(&legacy, config.get().await?.as_ref()).await }
        })
    };
    vec![
        step("memory", &config, &target, |value, target| {
            if field(value.get("features"), "memories") != Some(&Value::Bool(false)) {
                return Vec::new();
            }
            let memory = target.memory.clone();
            vec![ImportUnit::new("memories", move |_| async move {
                memory.set_enabled(false).await?;
                Ok(UnitOutcome::done())
            })]
        }),
        step("pack", &config, &target, |value, target| {
            let (value, target) = (value.clone(), target.clone());
            vec![ImportUnit::new("disabled", move |_| async move {
                disable_packs(&target, &value).await
            })]
        }),
        step("skill", &config, &target, |value, target| {
            if !field(value.get("skills"), "config").is_some_and(Value::is_array) {
                return Vec::new();
            }
            let (value, target) = (value.clone(), target.clone());
            vec![ImportUnit::new("disabled", move |_| async move {
                disable_skills(&target, &value).await
            })]
        }),
        step("mcp-server", &config, &target, |value, target| {
            table(value.get("mcp_servers"))
                .into_iter()
                .flatten()
                .map(|(name, server)| {
                    let (name, server, target) = (name.clone(), server.clone(), target.clone());
                    ImportUnit::new(name.clone(), move |_| async move {
                        add_mcp_server(&target, &name, &server).await
                    })
                    .with_final_skip(MCP_SERVER_SET)
                })
                .collect()
        }),
        unsupported,
    ]
}
