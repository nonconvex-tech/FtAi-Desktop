//! 能力包里有什么（照 0.12 的 contents.ts，规则翻译自旧版 `core-plugins/src/loader.rs` 与 `store.rs`）：
//! - Skill：清单给的目录，没给时是 `./skills`（存在时）；Skill 本身交给 skills 插件读；
//! - MCP：清单给的文件或内联对象，没给时是 `./.mcp.json`；文件是 `{ "mcpServers": { … } }` 或直接是服务器表，读不了或写错时
//!   当作没有；配置的整理与校验在 mcp 插件；
//! - App（`./.app.json` 的 `{ "apps": { <名字>: { "id": … } } }`）与钩子只列出：旧版桌面端两者都不进运行时。钩子的默认位置先看
//!   根目录的 `hooks.json`，再看 `hooks/hooks.json`。

use std::collections::BTreeSet;
use std::path::{Path, PathBuf};

use serde_json::{Map, Value};

use crate::manifest::{Manifest, ManifestHooks, ManifestServers};
use crate::types::{PackApp, PackHook};

/// 读 JSON 文件；没有、读不了或不是合法 JSON 时为 None。
fn read_json(path: &Path) -> Option<Value> {
    serde_json::from_slice(&std::fs::read(path).ok()?).ok()
}

/// Skill 目录：清单给的（去重、按路径的字符串排序），没给时是存在的 `./skills`。
pub fn pack_skill_paths(root: &Path, manifest: &Manifest) -> Vec<PathBuf> {
    if !manifest.skills.is_empty() {
        let unique: BTreeSet<String> = manifest
            .skills
            .iter()
            .map(|path| path.to_string_lossy().into_owned())
            .collect();
        return unique.into_iter().map(PathBuf::from).collect();
    }
    let fallback = root.join("skills");
    if fallback.is_dir() {
        vec![fallback]
    } else {
        Vec::new()
    }
}

/// `.mcp.json` 的两种写法：`{ "mcpServers": { … } }` 或直接是服务器表（同旧版 `PluginMcpFile`）。
fn server_map(value: Option<&Value>) -> Map<String, Value> {
    let Some(Value::Object(value)) = value else {
        return Map::new();
    };
    match value.get("mcpServers") {
        Some(Value::Object(servers)) => servers.clone(),
        None => value.clone(),
        Some(_) => Map::new(),
    }
}

/// MCP 服务器，原样（校验在 mcp 插件，单个写错只影响它自己）。
pub fn pack_servers(root: &Path, manifest: &Manifest) -> Map<String, Value> {
    match &manifest.mcp_servers {
        Some(ManifestServers::Inline(inline)) => server_map(Some(&Value::Object(inline.clone()))),
        Some(ManifestServers::Path(path)) => server_map(read_json(path).as_ref()),
        None => server_map(read_json(&root.join(".mcp.json")).as_ref()),
    }
}

/// 声明的 App，按名字排序。
pub fn pack_apps(root: &Path, manifest: &Manifest) -> Vec<PackApp> {
    let file = read_json(
        &manifest
            .apps
            .clone()
            .unwrap_or_else(|| root.join(".app.json")),
    );
    let Some(apps) = file
        .as_ref()
        .and_then(|file| file.get("apps"))
        .and_then(Value::as_object)
    else {
        return Vec::new();
    };
    let mut names: Vec<&String> = apps.keys().collect();
    names.sort();
    names
        .into_iter()
        .map(|name| PackApp {
            name: name.clone(),
            id: apps[name]
                .get("id")
                .and_then(Value::as_str)
                .map(str::to_owned),
        })
        .collect()
}

fn sorted_unique(values: Vec<String>) -> Vec<String> {
    values
        .into_iter()
        .collect::<BTreeSet<_>>()
        .into_iter()
        .collect()
}

/// 一份 `{ hooks: { <事件>: [ { matcher?, hooks: [ { type, command } ] } ] } }` 里的事件（同旧版 `hook_event_details`）。
fn hook_events(file: Option<&Value>) -> Vec<PackHook> {
    let Some(events) = file
        .and_then(|file| file.get("hooks"))
        .and_then(Value::as_object)
    else {
        return Vec::new();
    };
    let mut names: Vec<&String> = events.keys().collect();
    names.sort();
    names
        .into_iter()
        .filter_map(|event| {
            let groups = events[event]
                .as_array()
                .filter(|groups| !groups.is_empty())?;
            let (mut matchers, mut types, mut commands) = (Vec::new(), Vec::new(), Vec::new());
            for group in groups.iter().filter_map(Value::as_object) {
                if let Some(matcher) = group.get("matcher").and_then(Value::as_str) {
                    matchers.push(matcher.to_owned());
                }
                let handlers = group.get("hooks").and_then(Value::as_array);
                for handler in handlers.into_iter().flatten().filter_map(Value::as_object) {
                    if let Some(kind) = handler.get("type").and_then(Value::as_str) {
                        types.push(kind.to_owned());
                    }
                    if let Some(command) = handler.get("command").and_then(Value::as_str) {
                        commands.push(command.to_owned());
                    }
                }
            }
            Some(PackHook {
                event: event.clone(),
                matchers: sorted_unique(matchers),
                types: sorted_unique(types),
                commands: sorted_unique(commands),
            })
        })
        .collect()
}

/// 声明的钩子事件，按事件名排序，几份里同名的只留第一个（同旧版 `merge_hook_summaries`）。
pub fn pack_hooks(root: &Path, manifest: &Manifest) -> Vec<PackHook> {
    let files: Vec<Option<Value>> = match &manifest.hooks {
        None => {
            let codex = root.join("hooks.json");
            let path = if codex.is_file() {
                codex
            } else {
                root.join("hooks").join("hooks.json")
            };
            vec![read_json(&path)]
        }
        Some(ManifestHooks::Inline(inline)) => inline.iter().cloned().map(Some).collect(),
        Some(ManifestHooks::Paths(paths)) => paths.iter().map(|path| read_json(path)).collect(),
    };
    let mut hooks: Vec<PackHook> = files
        .iter()
        .flat_map(|file| hook_events(file.as_ref()))
        .collect();
    // 稳定排序：同名的保持读到的先后，下面只留第一个
    hooks.sort_by(|left, right| left.event.cmp(&right.event));
    let mut seen = BTreeSet::new();
    hooks.retain(|hook| seen.insert(hook.event.clone()));
    hooks
}
