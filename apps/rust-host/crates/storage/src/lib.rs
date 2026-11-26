//! 插件存储域：一个域是 `$FTAI_HOST_HOME/storages/<名字>.json` 一个文件，格式与 0.12 的 storage-domain（storage-json 的单文件布局）
//! 相同，0.12 写下的文件原地可用：
//!
//! ```json
//! { "unit": { "name": "ftai_account", "version": 1 }, "global": { … }, "tables": { "<表>": { "<键>": { … } } } }
//! ```
//!
//! - 版本不同的文件按错误处理，不覆盖（同 0.12 的 `version-mismatch`）；`global` 为 null 表示从没写过，取初始值。
//! - 每次修改整份重写（两空格缩进加结尾换行，同 0.12），以 0600 原子替换；写失败时内存里的状态回到修改前。
//! - 记录的值按调用方给的类型读写；读出的值不合类型时报错，不当作没有。
//! - 按记录存的布局（每条记录一个文件）见 [`records`]。
//! - 同 0.12：文件不加跨进程锁。并存期一份数据同一时间只由一个宿主写；
//!   两个宿主都可能写的域（工作区登记）在每次修改前 [`Domain::reload`]。

pub mod records;

use std::path::{Path, PathBuf};
use std::sync::Mutex;

use ftai_atomic_write::{WriteOptions, write_file_atomic};
use serde::Serialize;
use serde::de::DeserializeOwned;
use serde_json::{Map, Value, json};

const WRITE_OPTIONS: WriteOptions = WriteOptions {
    mode: 0o600,
    dir_mode: Some(0o700),
};

/// 域的声明：名字（即文件名）、版本与表名。
#[derive(Debug, Clone, Copy)]
pub struct DomainSpec {
    pub name: &'static str,
    pub version: u64,
    pub tables: &'static [&'static str],
}

struct State {
    /// None 表示从没写过（文件里是 null）。
    global: Option<Value>,
    tables: Map<String, Value>,
}

/// 一个打开的存储域。`G` 是全局槽的类型；没有全局槽的域用 `()`。
pub struct Domain<G> {
    spec: DomainSpec,
    path: PathBuf,
    initial: G,
    state: Mutex<State>,
}

/// 存储目录：`$FTAI_HOST_HOME/storages`。
pub fn storages_dir(data_home: &Path) -> PathBuf {
    data_home.join("storages")
}

impl<G: Serialize + DeserializeOwned + Clone> Domain<G> {
    /// 打开（文件不存在时为空域，第一次写入时建出）。文件不是这个域的、版本不同或全局槽不合类型时报错。
    pub fn open(storages: &Path, spec: DomainSpec, initial: G) -> anyhow::Result<Domain<G>> {
        let path = storages.join(format!("{}.json", spec.name));
        let state = read(&path, &spec)?;
        let domain = Domain {
            spec,
            path,
            initial,
            state: Mutex::new(state),
        };
        // 全局槽在打开时就校验一次，坏了不等到第一次读
        domain.global()?;
        Ok(domain)
    }

    /// 从文件重读（文件不在时为空域）。给并存期两个宿主都可能写的域用：写前重读，不拿内存里的旧内容盖掉另一个宿主的修改。
    /// 读不了或不合格式时报错，内存里的状态不变。
    pub fn reload(&self) -> anyhow::Result<()> {
        let state = read(&self.path, &self.spec)?;
        *self.state.lock().unwrap() = state;
        self.global().map(|_| ())
    }

    /// 全局槽；从没写过时是初始值。
    pub fn global(&self) -> anyhow::Result<G> {
        let state = self.state.lock().unwrap();
        match &state.global {
            None => Ok(self.initial.clone()),
            Some(value) => serde_json::from_value(value.clone()).map_err(|error| {
                anyhow::anyhow!(
                    "storage domain '{}': stored global does not match its schema: {error}",
                    self.spec.name
                )
            }),
        }
    }

    pub fn set_global(&self, value: &G) -> anyhow::Result<()> {
        let value = serde_json::to_value(value)?;
        self.update(|state| {
            state.global = Some(value);
        })
    }

    /// 一条记录；没有时为 None。
    pub fn record<V: DeserializeOwned>(&self, table: &str, key: &str) -> anyhow::Result<Option<V>> {
        let state = self.state.lock().unwrap();
        let Some(value) = self.table(&state, table)?.get(key) else {
            return Ok(None);
        };
        Ok(Some(self.decode(table, key, value)?))
    }

    /// 一张表的全部记录，按写入顺序。
    pub fn records<V: DeserializeOwned>(&self, table: &str) -> anyhow::Result<Vec<(String, V)>> {
        let state = self.state.lock().unwrap();
        self.table(&state, table)?
            .iter()
            .map(|(key, value)| Ok((key.clone(), self.decode(table, key, value)?)))
            .collect()
    }

    pub fn put<V: Serialize>(&self, table: &str, key: &str, value: &V) -> anyhow::Result<()> {
        let value = serde_json::to_value(value)?;
        self.check_table(table)?;
        self.update(|state| {
            records(state, table).insert(key.to_owned(), value);
        })
    }

    /// 删除一条记录；本来就没有时不写盘。
    pub fn delete(&self, table: &str, key: &str) -> anyhow::Result<()> {
        self.check_table(table)?;
        if !self.state.lock().unwrap().tables[table]
            .as_object()
            .is_some_and(|records| records.contains_key(key))
        {
            return Ok(());
        }
        self.update(|state| {
            records(state, table).shift_remove(key);
        })
    }

    fn check_table(&self, table: &str) -> anyhow::Result<()> {
        if !self.spec.tables.contains(&table) {
            anyhow::bail!(
                "storage domain '{}' does not declare table '{table}'",
                self.spec.name
            );
        }
        Ok(())
    }

    fn table<'a>(&self, state: &'a State, table: &str) -> anyhow::Result<&'a Map<String, Value>> {
        self.check_table(table)?;
        Ok(state.tables[table]
            .as_object()
            .expect("tables are objects after parsing"))
    }

    fn decode<V: DeserializeOwned>(
        &self,
        table: &str,
        key: &str,
        value: &Value,
    ) -> anyhow::Result<V> {
        serde_json::from_value(value.clone()).map_err(|error| {
            anyhow::anyhow!(
                "storage domain '{}': stored record '{key}' in table '{table}' does not match its schema: {error}",
                self.spec.name
            )
        })
    }

    /// 在锁内修改并整份写盘；写失败时恢复修改前的状态。
    fn update(&self, edit: impl FnOnce(&mut State)) -> anyhow::Result<()> {
        let mut state = self.state.lock().unwrap();
        let previous = State {
            global: state.global.clone(),
            tables: state.tables.clone(),
        };
        edit(&mut state);
        let document = json!({
            "unit": { "name": self.spec.name, "version": self.spec.version },
            "global": state.global.clone().unwrap_or(Value::Null),
            "tables": state.tables,
        });
        let text = format!("{}\n", serde_json::to_string_pretty(&document)?);
        if let Err(error) = write_file_atomic(&self.path, text.as_bytes(), WRITE_OPTIONS) {
            *state = previous;
            return Err(anyhow::Error::new(error)
                .context(format!("write storage domain '{}'", self.spec.name)));
        }
        Ok(())
    }
}

fn records<'a>(state: &'a mut State, table: &str) -> &'a mut Map<String, Value> {
    state
        .tables
        .get_mut(table)
        .and_then(Value::as_object_mut)
        .expect("declared tables are objects")
}

/// 读文件；不存在时为空域。
fn read(path: &Path, spec: &DomainSpec) -> anyhow::Result<State> {
    match std::fs::read_to_string(path) {
        Ok(text) => parse(&text, spec),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(State {
            global: None,
            tables: spec
                .tables
                .iter()
                .map(|table| ((*table).to_owned(), Value::Object(Map::new())))
                .collect(),
        }),
        Err(error) => Err(error.into()),
    }
}

/// 解析文件，同 0.12 的 storage-json 的 `parse`：只收声明过的表，没出现的表为空。
fn parse(text: &str, spec: &DomainSpec) -> anyhow::Result<State> {
    let name = spec.name;
    let document: Value = serde_json::from_str(text)
        .map_err(|_| anyhow::anyhow!("unit '{name}': file is not valid JSON"))?;
    let Some(document) = document.as_object() else {
        anyhow::bail!("unit '{name}': file is not a JSON object");
    };
    let unit = document.get("unit").and_then(Value::as_object);
    let version = unit
        .and_then(|unit| unit.get("version"))
        .and_then(Value::as_u64);
    if unit
        .and_then(|unit| unit.get("name"))
        .and_then(Value::as_str)
        != Some(name)
        || version.is_none()
    {
        anyhow::bail!("unit '{name}': missing or foreign unit header");
    }
    if version != Some(spec.version) {
        anyhow::bail!(
            "unit '{name}': stored version {} != expected {}",
            version.unwrap_or_default(),
            spec.version
        );
    }
    let Some(stored) = document.get("tables").and_then(Value::as_object) else {
        anyhow::bail!("unit '{name}': tables is not an object");
    };
    let mut tables = Map::new();
    for table in spec.tables {
        let records = match stored.get(*table) {
            None => Map::new(),
            Some(Value::Object(records)) => records.clone(),
            Some(_) => anyhow::bail!("unit '{name}': table '{table}' is not an object"),
        };
        tables.insert((*table).to_owned(), Value::Object(records));
    }
    let global = match document.get("global") {
        None | Some(Value::Null) => None,
        Some(value) => Some(value.clone()),
    };
    Ok(State { global, tables })
}
