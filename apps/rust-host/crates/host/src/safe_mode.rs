//! 安全模式（`--managed --safe-mode`）：正常启动连续失败两次之后，只启用对话、登录与设置所必需的部分，其余内置功能与装的插件都停用。
//! 目的是让用户还能打开应用、看到自己的对话，并经主进程的生命线页更新或导出诊断。
//!
//! 按「启用哪些」列名单，不列「停用哪些」：新加的插件与下游发行版追加的默认都停用。停用只管这一次启动，不改用户的开关。

use std::collections::HashSet;

use serde::Serialize;
use serde_json::Value;

use crate::Paths;

/// 照常启用的核心插件（组合里的名字）。
const KEPT: &[&str] = &[
    "agent",
    "jobs",
    "tool-jobs",
    "tool-search",
    "tool-bash",
    "tool-pwsh",
    "fs",
    "fs-observation-policy",
    "tool-fs",
    "tool-fs-search",
    "present",
    "spill",
    "attachments",
    "tool-ask-user",
    "tool-todo",
    "goal",
    "tool-goal",
    "orchestrator",
    "session-title",
    "subagent",
    "tool-working-directory",
    "sandbox",
    "guardian",
    "credentials-file",
    "credentials-keyring",
    "network",
    "files",
    "git",
    "workspace",
    "sessions",
    "ftai-account",
    "providers",
    "model-network",
];

/// 应用自己的行之外照常加载的一方插件：只有界面一半，更新由主进程做。
const KEPT_ROWS: &[&str] = &["@ftai/plugin-update"];

/// 停用的核心插件里用户认得的功能，与它们的名称。没有列出、也没有「功能」行的只在日志里写。
const NAMED: &[(&str, &str, &str)] = &[
    ("mcp", "MCP 服务器", "MCP servers"),
    ("skills", "Skill", "Skills"),
    ("packs", "能力包", "Packs"),
    ("data-sources", "数据源", "Data sources"),
    ("schedule", "定时任务", "Scheduled tasks"),
    ("memory", "记忆", "Memory"),
    ("web-search", "联网搜索", "Web search"),
    ("browser", "浏览器操作", "Browser control"),
];

/// 停用的一项功能的名称，两种语言各一份。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Feature {
    #[serde(rename = "zhCN")]
    pub zh_cn: String,
    #[serde(rename = "enUS")]
    pub en_us: String,
}

impl Feature {
    fn new(zh_cn: &str, en_us: &str) -> Feature {
        Feature {
            zh_cn: zh_cn.to_owned(),
            en_us: en_us.to_owned(),
        }
    }
}

/// 组合里这次不启用的核心插件。
pub fn disabled_core(composition: &[(&'static str, Value)]) -> Vec<&'static str> {
    composition
        .iter()
        .map(|(name, _)| *name)
        .filter(|name| !KEPT.contains(name))
        .collect()
}

/// TS 插件的配置里只留应用自己的行与 [`KEPT_ROWS`]，不加载其余一方插件与用户装的插件，返回停用了哪些功能。
pub fn trim(config: &mut Value, paths: &Paths, disabled_core: &[&str]) -> Vec<Feature> {
    let mut features = Vec::new();
    let mut bound = HashSet::new();
    if let Some(rows) = config.get_mut("bundled").and_then(Value::as_array_mut) {
        rows.retain(|row| {
            let dir = std::path::Path::new(row["dir"].as_str().unwrap_or_default());
            if crate::APP_ROWS
                .iter()
                .chain(KEPT_ROWS)
                .any(|name| dir.ends_with(name))
            {
                return true;
            }
            bound.extend(
                row["core"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter_map(|core| core.as_str().map(str::to_owned)),
            );
            features.extend(title(dir));
            false
        });
    }
    features.extend(
        NAMED
            .iter()
            .filter(|(name, ..)| disabled_core.contains(name) && !bound.contains(*name))
            .map(|(_, zh_cn, en_us)| Feature::new(zh_cn, en_us)),
    );
    if let Some(config) = config.as_object_mut()
        && config.remove("packages").is_some()
        && has_installed(&paths.data_home.join("plugins"))
    {
        features.push(Feature::new("安装的插件", "Installed plugins"));
    }
    features
}

/// 包自带的名称（`locale/` 下的 `meta.title`）。没有的（如只给别的插件用的）不算用户认得的功能。
fn title(dir: &std::path::Path) -> Option<Feature> {
    let read = |file: &str| {
        let text = std::fs::read(dir.join("locale").join(file)).ok()?;
        let locale: Value = serde_json::from_slice(&text).ok()?;
        locale["meta"]["title"].as_str().map(str::to_owned)
    };
    Some(Feature {
        zh_cn: read("zh-CN.json")?,
        en_us: read("en.json")?,
    })
}

fn has_installed(plugins: &std::path::Path) -> bool {
    std::fs::read(plugins.join("package.json"))
        .ok()
        .and_then(|text| serde_json::from_slice::<Value>(&text).ok())
        .is_some_and(|manifest| {
            manifest["dependencies"]
                .as_object()
                .is_some_and(|dependencies| !dependencies.is_empty())
        })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    /// 名单里的名字都在组合里：改了插件名却漏改名单，安全模式就起不来对话。
    #[test]
    fn everything_kept_is_composed() {
        let root = tempfile::tempdir().unwrap();
        let paths = Paths {
            data_home: root.path().join("host"),
            ftai_home: root.path().join("ftai"),
            agents_home: root.path().join("agents"),
            install: Default::default(),
        };
        let composed: Vec<&str> = crate::composition(&paths)
            .unwrap()
            .into_iter()
            .map(|(name, _)| name)
            .collect();
        // 凭据按安装二选一
        let missing: Vec<_> = KEPT
            .iter()
            .filter(|name| !composed.contains(name) && !name.starts_with("credentials-"))
            .collect();
        assert!(missing.is_empty(), "not composed: {missing:?}");
        for (name, ..) in NAMED {
            assert!(composed.contains(name) && !KEPT.contains(name), "{name}");
        }
    }

    #[test]
    fn only_the_application_rows_are_left() {
        let root = tempfile::tempdir().unwrap();
        let package = |name: &str, title: Option<&str>| {
            let dir = root.path().join("node_modules").join(name);
            std::fs::create_dir_all(dir.join("locale")).unwrap();
            for file in ["zh-CN.json", "en.json"] {
                if let Some(title) = title {
                    let locale = json!({ "meta": { "title": title } });
                    std::fs::write(dir.join("locale").join(file), locale.to_string()).unwrap();
                }
            }
            dir
        };
        let mut config = json!({
            "bundled": [
                { "dir": package("@ftai/client-app", None), "core": [] },
                { "dir": package("@ftai/plugin-remote-control", Some("remote")), "core": ["remote-control"] },
                { "dir": package("@ftai/plugin-market", None), "core": [] },
            ],
            "packages": {},
        });
        let paths = Paths {
            data_home: root.path().join("host"),
            ftai_home: root.path().join("ftai"),
            agents_home: root.path().join("agents"),
            install: Default::default(),
        };
        let plugins = paths.data_home.join("plugins");
        std::fs::create_dir_all(&plugins).unwrap();
        std::fs::write(
            plugins.join("package.json"),
            r#"{"dependencies":{"x":"1"}}"#,
        )
        .unwrap();
        let features = trim(&mut config, &paths, &["remote-control", "mcp"]);
        assert_eq!(config["bundled"].as_array().unwrap().len(), 1);
        assert!(config.get("packages").is_none());
        let names: Vec<&str> = features.iter().map(|f| f.en_us.as_str()).collect();
        assert_eq!(names, ["remote", "MCP servers", "Installed plugins"]);
    }
}
