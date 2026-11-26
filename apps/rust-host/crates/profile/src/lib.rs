//! profile 补丁层（`$FTAI_HOST_HOME/profiles/ftai/cordis.patch.yml`）的读写，对应 0.12 的 configEditor：用户在设置里改的
//! 插件配置写在这里，按行 id 找到那一行，整体替换它的 `config`。文件与 0.12 共用，格式不变：
//!
//! - 读：顶层是一个 YAML 序列，每行是 `{id, name?, config?}`；同一个 id 有多行时以最后一行为准，带 `insert` 的行不算
//!   （同 0.12 的 `findLastIndex`）。
//! - 写：持有 profile 目录下 `package.json` 的跨进程写锁（与 0.12 写同一个文件时互相排斥），在锁里读最新内容、改、
//!   原子替换，权限 0600。没有这一行时追加 `{id, name, config}`。
//! - 只重写改动的那一行：其余行（含 `!!js` 表达式与注释）按原文保留。YAML 库读不回 `!!js` 标签，整份重写会把表达式
//!   变成普通字符串。0.12 写出的是块状序列（每行以顶格的 `- ` 开头），不是这种排版的文件拒绝写入，不冒险改坏。

use std::path::{Path, PathBuf};

use ftai_atomic_write::{DEFAULT_LOCK_WAIT, WriteOptions, with_file_lock, write_file_atomic};
use serde_json::Value;
use serde_yaml_ng::{Mapping, Value as Yaml};

/// 我们的 profile 名（0.12 宿主用的那个）。
pub const PROFILE_NAME: &str = "ftai";

/// 一个 profile 的补丁层。
#[derive(Debug, Clone)]
pub struct ProfilePatch {
    dir: PathBuf,
}

impl ProfilePatch {
    /// `data_home` 是宿主数据目录（`FTAI_HOST_HOME`）。
    pub fn new(data_home: &Path) -> ProfilePatch {
        ProfilePatch {
            dir: data_home.join("profiles").join(PROFILE_NAME),
        }
    }

    pub fn path(&self) -> PathBuf {
        self.dir.join("cordis.patch.yml")
    }

    /// 补丁里的各行；文件不存在时为空。
    fn rows(&self) -> anyhow::Result<Vec<Yaml>> {
        match std::fs::read_to_string(self.path()) {
            Ok(text) => parse(&text),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(Vec::new()),
            Err(error) => Err(anyhow::anyhow!("read {}: {error}", self.path().display())),
        }
    }

    /// 某一行的 config（转成 JSON）。文件、这一行或它的 config 不存在时为 None。
    pub fn config(&self, id: &str) -> anyhow::Result<Option<Value>> {
        let rows = self.rows()?;
        let Some(row) = find_row(&rows, id, None) else {
            return Ok(None);
        };
        rows[row]
            .get("config")
            .map(|config| {
                serde_yaml_ng::from_value::<Value>(config.clone())
                    .map_err(|error| anyhow::anyhow!("profile patch row \"{id}\": {error}"))
            })
            .transpose()
    }

    /// 某一行是否停用：0.12 的插件管理（「功能」页）把开关写成这一行的 `disabled: true/false`。补丁按顺序叠加，
    /// 所以取最后一个写了布尔值的同 id 行；`!!js` 表达式不是用户的开关，不算。没有这样的行时为 None。
    pub fn disabled(&self, id: &str) -> anyhow::Result<Option<bool>> {
        Ok(self.rows()?.iter().rev().find_map(|row| {
            let Yaml::Mapping(map) = row else {
                return None;
            };
            if map.get("id").and_then(Yaml::as_str) != Some(id) || map.contains_key("insert") {
                return None;
            }
            map.get("disabled").and_then(Yaml::as_bool)
        }))
    }

    /// 改写某一行的 config：在写锁里读最新内容交给 `change`，它返回新的 config（None 表示删掉 config，这一行只剩
    /// id 与 name 时整行删掉）。`name` 是新建这一行时写的包名。
    pub async fn edit(
        &self,
        id: &str,
        name: &str,
        change: impl FnOnce(Option<Value>) -> anyhow::Result<Option<Value>>,
    ) -> anyhow::Result<()> {
        std::fs::create_dir_all(&self.dir)?;
        let path = self.path();
        with_file_lock(
            &self.dir.join("package.json"),
            DEFAULT_LOCK_WAIT,
            || async {
                let before = match std::fs::read_to_string(&path) {
                    Ok(text) => text,
                    Err(error) if error.kind() == std::io::ErrorKind::NotFound => "[]\n".to_owned(),
                    Err(error) => return Err(anyhow::anyhow!("read {}: {error}", path.display())),
                };
                let after = edit_text(&before, id, name, change)?;
                write_file_atomic(
                    &path,
                    after.as_bytes(),
                    WriteOptions {
                        mode: 0o600,
                        dir_mode: None,
                    },
                )?;
                Ok(())
            },
        )
        .await
    }
}

fn parse(text: &str) -> anyhow::Result<Vec<Yaml>> {
    match serde_yaml_ng::from_str::<Yaml>(text)? {
        Yaml::Sequence(rows) => Ok(rows),
        Yaml::Null => Ok(Vec::new()),
        _ => anyhow::bail!("profile patch must be a YAML sequence"),
    }
}

/// 最后一个 id 相符、不带 `insert`、包名相符（给了的话）的行。
fn find_row(rows: &[Yaml], id: &str, name: Option<&str>) -> Option<usize> {
    rows.iter().rposition(|row| {
        let Yaml::Mapping(map) = row else {
            return false;
        };
        map.get("id").and_then(Yaml::as_str) == Some(id)
            && !map.contains_key("insert")
            && name.is_none_or(|name| {
                map.get("name")
                    .and_then(Yaml::as_str)
                    .is_none_or(|row_name| row_name == name)
            })
    })
}

/// 补丁文件按行切开：开头的说明（注释与空行）与每一行的原文（从顶格的 `- ` 起，到下一行之前）。
struct Layout {
    header: String,
    rows: Vec<String>,
}

fn layout(text: &str) -> anyhow::Result<Layout> {
    let mut header = String::new();
    let mut rows: Vec<String> = Vec::new();
    let mut body_started = false;
    for line in text.split_inclusive('\n') {
        if line.starts_with("- ") || line.trim_end() == "-" {
            rows.push(line.to_owned());
            body_started = true;
        } else if let Some(row) = rows.last_mut() {
            row.push_str(line);
        } else {
            let trimmed = line.trim();
            if trimmed.is_empty() || trimmed.starts_with('#') {
                header.push_str(line);
            } else if trimmed == "[]" && !body_started {
                // 空序列：没有行
            } else {
                anyhow::bail!("profile patch is not a block sequence; refusing to rewrite it");
            }
        }
    }
    Ok(Layout { header, rows })
}

/// 一行原文解析出的内容（单元素序列）。
fn row_value(text: &str) -> anyhow::Result<Yaml> {
    parse(text)?
        .into_iter()
        .next()
        .ok_or_else(|| anyhow::anyhow!("empty profile patch row"))
}

/// 一行写回的原文：0.12 的块状排版（`- ` 开头，其余缩进两格）。
fn render_row(row: &Mapping) -> anyhow::Result<String> {
    Ok(serde_yaml_ng::to_string(&Yaml::Sequence(vec![
        Yaml::Mapping(row.clone()),
    ]))?)
}

fn edit_text(
    before: &str,
    id: &str,
    name: &str,
    change: impl FnOnce(Option<Value>) -> anyhow::Result<Option<Value>>,
) -> anyhow::Result<String> {
    let Layout { header, mut rows } = layout(before)?;
    let parsed = rows
        .iter()
        .map(|row| row_value(row))
        .collect::<anyhow::Result<Vec<_>>>()?;
    let index = find_row(&parsed, id, Some(name));
    let current = index
        .and_then(|index| parsed[index].get("config").cloned())
        .map(serde_yaml_ng::from_value::<Value>)
        .transpose()
        .map_err(|error| anyhow::anyhow!("profile patch row \"{id}\": {error}"))?;
    let next = change(current)?
        .map(|config| serde_yaml_ng::to_value(&config))
        .transpose()?;
    match (index, next) {
        (Some(index), next) => {
            let Yaml::Mapping(mut map) = parsed[index].clone() else {
                anyhow::bail!("profile patch row \"{id}\" is not a mapping");
            };
            match next {
                Some(config) => {
                    map.insert("config".into(), config);
                }
                None => {
                    map.remove("config");
                }
            }
            let empty = map
                .keys()
                .all(|key| matches!(key.as_str(), Some("id" | "name")));
            if empty {
                rows.remove(index);
            } else {
                rows[index] = render_row(&map)?;
            }
        }
        (None, Some(config)) => {
            let mut map = Mapping::new();
            map.insert("id".into(), id.into());
            map.insert("name".into(), name.into());
            map.insert("config".into(), config);
            rows.push(render_row(&map)?);
        }
        (None, None) => {}
    }
    let body = if rows.is_empty() {
        "[]\n".to_owned()
    } else {
        rows.iter()
            .map(|row| {
                if row.ends_with('\n') {
                    row.clone()
                } else {
                    format!("{row}\n")
                }
            })
            .collect()
    };
    Ok(format!("{header}{body}"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    const SAMPLE: &str = "# Your patch layer for this dsh profile.\n# second line\n- id: llm-pi-ai\n  name: \"@deepseek-ai/dsh-llm-pi-ai\"\n  config:\n    providers:\n      custom-a:\n        displayName: A\n        api: openai-responses\n- id: session-persistence-jsonl\n  config:\n    root: !!js dshHomePath('sessions')\n- id: agent-default-model\n  name: \"@deepseek-ai/dsh-agent-default-model\"\n  config:\n    provider: ftai\n    model: m\n";

    #[test]
    fn reads_and_rewrites_one_row_keeping_the_rest() {
        let dir = tempfile::tempdir().unwrap();
        let patch = ProfilePatch::new(dir.path());
        std::fs::create_dir_all(patch.path().parent().unwrap()).unwrap();
        std::fs::write(patch.path(), SAMPLE).unwrap();
        assert_eq!(
            patch.config("agent-default-model").unwrap(),
            Some(json!({ "provider": "ftai", "model": "m" }))
        );
        assert_eq!(patch.config("missing").unwrap(), None);

        let after = edit_text(
            SAMPLE,
            "agent-default-model",
            "@deepseek-ai/dsh-agent-default-model",
            |current| {
                assert_eq!(current.unwrap()["model"], "m");
                Ok(Some(
                    json!({ "provider": "ftai", "model": "x", "reasoningEffort": "low" }),
                ))
            },
        )
        .unwrap();
        // 开头的说明注释、其他行（含 !!js 表达式）原样保留
        assert!(after.starts_with("# Your patch layer for this dsh profile.\n# second line\n"));
        assert!(
            after.contains("    root: !!js dshHomePath('sessions')\n"),
            "{after}"
        );
        // 改的那一行按写入的键序重写，其余行一字不差
        assert!(after.ends_with("- id: agent-default-model\n  name: '@deepseek-ai/dsh-agent-default-model'\n  config:\n    provider: ftai\n    model: x\n    reasoningEffort: low\n"), "{after}");
        assert!(after.contains("  name: \"@deepseek-ai/dsh-llm-pi-ai\"\n"));
        let rows = parse(&after).unwrap();
        assert_eq!(rows.len(), 3);
        let config: Value =
            serde_yaml_ng::from_value(rows[2].get("config").unwrap().clone()).unwrap();
        assert_eq!(
            config,
            json!({ "provider": "ftai", "model": "x", "reasoningEffort": "low" })
        );
        assert_eq!(
            serde_yaml_ng::from_value::<Value>(rows[0].clone()).unwrap()["config"]["providers"]["custom-a"]
                ["api"],
            "openai-responses"
        );
    }

    #[test]
    fn reads_the_toggles_0_12_wrote() {
        let dir = tempfile::tempdir().unwrap();
        let patch = ProfilePatch::new(dir.path());
        assert_eq!(patch.disabled("ftai-watchlist").unwrap(), None);
        std::fs::create_dir_all(patch.path().parent().unwrap()).unwrap();
        // 0.12 写出的流式数组；后写的行覆盖先写的，没写开关的行与表达式不算
        std::fs::write(
            patch.path(),
            "# header\n[\n  { id: ftai-watchlist, disabled: true },\n  { id: ftai-notes, disabled: true },\n  { id: ftai-notes, disabled: false },\n  { id: ftai-feedback, disabled: true },\n  { id: ftai-feedback, config: { a: 1 } },\n  { id: credentials, disabled: !!js \"process.env.X\" }\n]\n",
        )
        .unwrap();
        assert_eq!(patch.disabled("ftai-watchlist").unwrap(), Some(true));
        assert_eq!(patch.disabled("ftai-notes").unwrap(), Some(false));
        assert_eq!(patch.disabled("ftai-feedback").unwrap(), Some(true));
        assert_eq!(patch.disabled("credentials").unwrap(), None);
        assert_eq!(patch.disabled("missing").unwrap(), None);
    }

    #[test]
    fn adds_missing_rows_and_drops_rows_left_empty() {
        let added = edit_text(
            "[]\n",
            "llm-pi-ai",
            "@deepseek-ai/dsh-llm-pi-ai",
            |current| {
                assert!(current.is_none());
                Ok(Some(
                    json!({ "providers": { "custom-b": { "displayName": "B" } } }),
                ))
            },
        )
        .unwrap();
        let rows = parse(&added).unwrap();
        assert_eq!(rows[0].get("id").unwrap().as_str(), Some("llm-pi-ai"));
        assert_eq!(
            rows[0].get("name").unwrap().as_str(),
            Some("@deepseek-ai/dsh-llm-pi-ai")
        );
        let removed = edit_text(&added, "llm-pi-ai", "@deepseek-ai/dsh-llm-pi-ai", |_| {
            Ok(None)
        })
        .unwrap();
        assert_eq!(removed, "[]\n");
    }

    #[tokio::test]
    async fn edit_writes_the_file_under_the_profile_lock() {
        let dir = tempfile::tempdir().unwrap();
        let patch = ProfilePatch::new(dir.path());
        patch
            .edit(
                "agent-default-model",
                "@deepseek-ai/dsh-agent-default-model",
                |_| Ok(Some(json!({ "provider": "ftai", "model": "m" }))),
            )
            .await
            .unwrap();
        assert_eq!(
            patch.config("agent-default-model").unwrap(),
            Some(json!({ "provider": "ftai", "model": "m" }))
        );
        // 锁在操作结束后释放
        assert!(!patch.path().with_file_name("package.json.lock").exists());
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(patch.path())
                .unwrap()
                .permissions()
                .mode();
            assert_eq!(mode & 0o777, 0o600);
        }
    }
}
