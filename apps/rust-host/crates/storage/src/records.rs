//! 按记录存的存储域，同 0.12 的 storage-json 的 `per-record` 布局：一个域是目录 `$FTAI_HOST_HOME/storages/<名字>/`，每条记录一个文件
//! `<表>/<键>.json`，内容是 `{ "version": <域版本>, "record": <值> }`（两空格缩进加结尾换行，同 0.12）。记录多、每次只改一条的域
//! 用它（导入台账），每记一条只写一个小文件，不整份重写。
//!
//! - 读：目录不在时为空域。读不出、不是 JSON、或版本不在认可范围（当前版本与兼容版本）的文件当作没有这条记录：同 0.12，
//!   一份坏文件不连累整个域，版本不认的丢弃而不迁移。文件名（键）不合 `[a-zA-Z0-9_-]+` 的不读。
//! - 写：每条记录单独以 0600 原子替换，目录 0700，一律标当前版本；写失败时内存不变。
//! - 不做 0.12 的全局槽，也不从单文件布局的旧文件引导：用到的域从一开始就是按记录存的。

use std::collections::{BTreeMap, HashMap};
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use ftai_atomic_write::{WriteOptions, write_file_atomic};
use serde::Serialize;
use serde::de::DeserializeOwned;
use serde_json::{Value, json};

const WRITE_OPTIONS: WriteOptions = WriteOptions {
    mode: 0o600,
    dir_mode: Some(0o700),
};

/// 按记录存的域的声明：名字（即目录名）、版本、仍然认的旧版本与表名。
#[derive(Debug, Clone, Copy)]
pub struct RecordDomainSpec {
    pub name: &'static str,
    pub version: u64,
    /// 改记录形状时升 `version` 并把旧版本列在这里：不在其中的记录读作没有。
    pub compatible_versions: &'static [u64],
    pub tables: &'static [&'static str],
}

impl RecordDomainSpec {
    fn accepts(&self, version: u64) -> bool {
        version == self.version || self.compatible_versions.contains(&version)
    }
}

/// 一个打开的按记录存的域。内存里是打开时读出的全部记录，之后的写入同时更新内存与文件。
pub struct RecordDomain {
    spec: RecordDomainSpec,
    dir: PathBuf,
    tables: Mutex<HashMap<&'static str, BTreeMap<String, Value>>>,
}

/// 记录的键会成为文件名，只允许各平台都安全的字符（同 0.12）。
fn safe_key(key: &str) -> bool {
    !key.is_empty()
        && key
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'-')
}

impl RecordDomain {
    /// 打开 `storages/<名字>/`，读出全部记录；目录不在时为空域，第一次写入时建出。
    pub fn open(storages: &Path, spec: RecordDomainSpec) -> anyhow::Result<RecordDomain> {
        let dir = storages.join(spec.name);
        let mut tables = HashMap::new();
        for table in spec.tables {
            tables.insert(*table, read_table(&dir.join(table), &spec)?);
        }
        Ok(RecordDomain {
            spec,
            dir,
            tables: Mutex::new(tables),
        })
    }

    /// 一条记录；没有时为 None。值不合类型时报错（同单文件布局：读出的值不合类型不当作没有）。
    pub fn record<V: DeserializeOwned>(&self, table: &str, key: &str) -> anyhow::Result<Option<V>> {
        let tables = self.tables.lock().unwrap();
        let Some(value) = self.table(&tables, table)?.get(key) else {
            return Ok(None);
        };
        serde_json::from_value(value.clone()).map(Some).map_err(|error| {
            anyhow::anyhow!(
                "storage domain '{}': stored record '{key}' in table '{table}' does not match its schema: {error}",
                self.spec.name
            )
        })
    }

    /// 写一条记录（整份替换它自己的文件）。
    pub fn put<V: Serialize>(&self, table: &str, key: &str, value: &V) -> anyhow::Result<()> {
        anyhow::ensure!(
            safe_key(key),
            "storage domain '{}': record key '{key}' is not path-safe",
            self.spec.name
        );
        let value = serde_json::to_value(value)?;
        let mut tables = self.tables.lock().unwrap();
        self.table(&tables, table)?;
        let document = json!({ "version": self.spec.version, "record": value });
        let text = format!("{}\n", serde_json::to_string_pretty(&document)?);
        let path = self.dir.join(table).join(format!("{key}.json"));
        write_file_atomic(&path, text.as_bytes(), WRITE_OPTIONS).map_err(|error| {
            anyhow::Error::new(error).context(format!(
                "write record '{key}' of storage domain '{}'",
                self.spec.name
            ))
        })?;
        tables
            .get_mut(table)
            .expect("declared tables are loaded")
            .insert(key.to_owned(), value);
        Ok(())
    }

    fn table<'a>(
        &self,
        tables: &'a HashMap<&'static str, BTreeMap<String, Value>>,
        table: &str,
    ) -> anyhow::Result<&'a BTreeMap<String, Value>> {
        tables.get(table).ok_or_else(|| {
            anyhow::anyhow!(
                "storage domain '{}' does not declare table '{table}'",
                self.spec.name
            )
        })
    }
}

/// 读一张表的记录文件；目录不在时为空表。列目录失败照实报错，单个文件读不出的当作没有。
fn read_table(dir: &Path, spec: &RecordDomainSpec) -> anyhow::Result<BTreeMap<String, Value>> {
    let mut records = BTreeMap::new();
    let entries = match std::fs::read_dir(dir) {
        Ok(entries) => entries,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(records),
        Err(error) => {
            return Err(anyhow::Error::new(error).context(format!("list {}", dir.display())));
        }
    };
    for entry in entries {
        let name = entry?.file_name();
        let Some(key) = name.to_str().and_then(|name| name.strip_suffix(".json")) else {
            continue;
        };
        if !safe_key(key) {
            continue;
        }
        let Ok(text) = std::fs::read_to_string(dir.join(&name)) else {
            continue;
        };
        if let Some(value) = parse_record(&text, spec) {
            records.insert(key.to_owned(), value);
        }
    }
    Ok(records)
}

/// 解析一条记录的文件；不是这个域认的（不是 JSON、没有版本或版本不认）时为 None。
fn parse_record(text: &str, spec: &RecordDomainSpec) -> Option<Value> {
    let Value::Object(mut document) = serde_json::from_str::<Value>(text).ok()? else {
        return None;
    };
    let version = document.get("version")?.as_u64()?;
    if !spec.accepts(version) {
        return None;
    }
    // 同 0.12：`record` 缺省时是 undefined，域层的校验会拒绝它；这里当作没有
    document.remove("record")
}
