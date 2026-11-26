//! pnpm 的 lockfile（`pnpm-lock.yaml`，lockfileVersion 9）里门禁要看的部分：每个包的来源（`resolution`）、插件目录直接安装的
//! 包，以及包之间的依赖（`snapshots`）。键与 0.12 门禁在 pnpm 钩子里拿到的相同：包是 `名字@版本`，peer 解析后缀 `(…)` 去掉。
//! 从本地包文件装的包（`pnpm add file:tarballs/x.tgz`）键是 `名字@file:tarballs/x.tgz`，版本号另记在它的 `version` 里。

use std::collections::{HashMap, HashSet};

use serde_yaml_ng::Value;

/// 一个包的来源。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Resolution {
    pub integrity: Option<String>,
    pub tarball: Option<String>,
    /// git、directory 等非注册表来源才有。
    pub kind: Option<String>,
}

/// 插件目录直接安装的一个包；版本不是普通版本号的（`link:`、别名、URL，读不出版本号的 `file:`）为 None。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Direct {
    pub name: String,
    pub version: Option<String>,
    /// 从本地包文件装的：`file:` 之后的路径（如 `tarballs/x.tgz`），版本号取自包表里的 `version`。
    pub tarball: Option<String>,
}

impl Direct {
    /// 它在包表与依赖表里的键：本地包文件是 `名字@file:路径`，其余是 `名字@版本`。没有版本号时为 None。
    pub fn id(&self) -> Option<String> {
        let version = self.version.as_ref()?;
        Some(match &self.tarball {
            Some(path) => format!("{}@file:{path}", self.name),
            None => format!("{}@{version}", self.name),
        })
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct Lockfile {
    /// `名字@版本` → 来源，按 lockfile 里的顺序。
    pub packages: Vec<(String, Resolution)>,
    pub direct: Vec<Direct>,
    /// `名字@版本` → 它依赖的包（`名字@版本`）。
    pub dependencies: HashMap<String, Vec<String>>,
}

/// 直接依赖的几种写法（同 0.12 门禁）。
const DIRECT_SECTIONS: [&str; 3] = ["dependencies", "optionalDependencies", "devDependencies"];
/// `snapshots` 里一个包依赖的写法。
const SNAPSHOT_SECTIONS: [&str; 2] = ["dependencies", "optionalDependencies"];

/// 去掉 peer 解析后缀：`1.0.0(peer@x)`、`@scope/name@1.0.0(peer@x)`。
pub(crate) fn without_peers(value: &str) -> &str {
    value.split_once('(').map_or(value, |(head, _)| head)
}

fn text(value: &Value, key: &str) -> Option<String> {
    value.get(key).and_then(Value::as_str).map(str::to_owned)
}

impl Lockfile {
    /// 解析 `pnpm-lock.yaml`。结构不对时报错（按拒绝处理）。
    pub fn parse(yaml: &str) -> anyhow::Result<Lockfile> {
        let root: Value = serde_yaml_ng::from_str(yaml)?;
        let mut lockfile = Lockfile::default();
        // 包表里写着的版本号：只有本地包文件这样的包要靠它，键里没有版本号
        let mut versions: HashMap<String, String> = HashMap::new();
        if let Some(packages) = root.get("packages").and_then(Value::as_mapping) {
            for (key, entry) in packages {
                let key = key
                    .as_str()
                    .ok_or_else(|| anyhow::anyhow!("non-string package key in lockfile"))?;
                let resolution = entry.get("resolution").unwrap_or(&Value::Null);
                if let Some(version) = text(entry, "version") {
                    versions.insert(without_peers(key).to_owned(), version);
                }
                lockfile.packages.push((
                    without_peers(key).to_owned(),
                    Resolution {
                        integrity: text(resolution, "integrity"),
                        tarball: text(resolution, "tarball"),
                        kind: text(resolution, "type"),
                    },
                ));
            }
        }
        if let Some(snapshots) = root.get("snapshots").and_then(Value::as_mapping) {
            for (key, entry) in snapshots {
                let key = key
                    .as_str()
                    .ok_or_else(|| anyhow::anyhow!("non-string snapshot key in lockfile"))?;
                let dependencies = lockfile
                    .dependencies
                    .entry(without_peers(key).to_owned())
                    .or_default();
                for section in SNAPSHOT_SECTIONS {
                    let Some(deps) = entry.get(section).and_then(Value::as_mapping) else {
                        continue;
                    };
                    for (name, version) in deps {
                        if let (Some(name), Some(version)) = (name.as_str(), version.as_str()) {
                            dependencies.push(format!("{name}@{}", without_peers(version)));
                        }
                    }
                }
            }
        }
        let importers = root
            .get("importers")
            .and_then(Value::as_mapping)
            .ok_or_else(|| anyhow::anyhow!("lockfile has no importers"))?;
        for importer in importers.values() {
            for section in DIRECT_SECTIONS {
                let Some(deps) = importer.get(section).and_then(Value::as_mapping) else {
                    continue;
                };
                for (name, dep) in deps {
                    let name = name
                        .as_str()
                        .ok_or_else(|| anyhow::anyhow!("non-string dependency name in lockfile"))?;
                    // lockfile 里是 `{ specifier, version }`；pnpm 钩子里是版本字符串，两种都认
                    let written = dep
                        .get("version")
                        .and_then(Value::as_str)
                        .or(dep.as_str())
                        .map(without_peers);
                    let tarball = written
                        .and_then(|version| version.strip_prefix("file:"))
                        .map(str::to_owned);
                    let version = match &tarball {
                        Some(path) => versions.get(&format!("{name}@file:{path}")).cloned(),
                        None => written
                            .filter(|version| {
                                version
                                    .bytes()
                                    .next()
                                    .is_some_and(|byte| byte.is_ascii_digit())
                            })
                            .map(str::to_owned),
                    };
                    lockfile.direct.push(Direct {
                        name: name.to_owned(),
                        version,
                        tarball,
                    });
                }
            }
        }
        Ok(lockfile)
    }

    /// 直接安装的包里，自己就是 `packages` 之一或依赖到它们的（包名），按 lockfile 里的顺序。
    pub fn direct_reaching(&self, packages: &HashSet<String>) -> Vec<String> {
        self.direct
            .iter()
            .filter(|direct| {
                let Some(id) = direct.id() else {
                    return false;
                };
                let mut seen = HashSet::new();
                let mut pending = vec![id];
                while let Some(package) = pending.pop() {
                    if packages.contains(&package) {
                        return true;
                    }
                    if let Some(dependencies) = self.dependencies.get(&package) {
                        pending.extend(
                            dependencies
                                .iter()
                                .filter(|dependency| !seen.contains(*dependency))
                                .cloned(),
                        );
                    }
                    seen.insert(package);
                }
                false
            })
            .map(|direct| direct.name.clone())
            .collect()
    }
}
