//! 会话的写法不随手变。登记过的会话写法落成 `fixtures/session-shapes.json`（起初是 0.12 的代码核对过的那些；2026-11-18 起
//! 不再支持装回 0.12.5，新写法确认后直接登记），会写会话的用例在结束时调 [`check`]，核对这个用例写下的会话没有超出那个范围：
//!
//! - 每个对象位置（会话头、事件行信封与 `data` 里的各层，判别字段 `type`、`kind`、`op`、`role` 的取值分出不同的位置）只用
//!   核对过的键，核对时每次都在的键一个不少；
//! - 每个标量位置的类型（字符串、数字、布尔、null）核对过。
//!
//! 超出的就是没登记过的写法：确认是有意的改动、已有的读取路径认得它之后，照报出的内容改 fixture。
//!
//! 只看结构，不看事件之间的关系（轮次与步骤的配对、工具调用与结果的对应），那一层由各用例对事件序列的断言守着。不拆不透明的
//! 部分：插件的记录（`plugin:*`，0.12 按 ignorable 跳过不认识的），工具参数的 JSON Schema 与工具私有的 `meta`（0.12 原样存取）。
//!
//! 给了 `FTAI_KEEP_SESSIONS` 时另把会话连同附件复制到那个目录下各用例自己的子目录（会话 id 在用例之间可能重复）；给了
//! `FTAI_RECORD_SESSION_SHAPES` 时不核对，把看到的结构写进那个目录（重新生成 fixture 时用）。

use std::collections::{BTreeMap, BTreeSet};
use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};

use serde_json::Value;

/// 不往下拆的键：取值的结构归别人所有，0.12 原样存取。
const OPAQUE_KEYS: &[&str] = &["parameters", "meta", "replayState"];
/// 判别字段：同一个位置上不同的取值算不同的位置。
const DISCRIMINANTS: &[&str] = &["type", "kind", "op", "role"];

/// 一批会话里看到的结构：每个对象位置每次出现时的键，每个标量位置的类型。
#[derive(Default)]
pub struct Shapes {
    pub objects: BTreeMap<String, Vec<BTreeSet<String>>>,
    pub values: BTreeSet<String>,
}

fn scalar(value: &Value) -> &'static str {
    match value {
        Value::Null => "null",
        Value::Bool(_) => "bool",
        Value::Number(_) => "number",
        Value::String(_) => "string",
        Value::Array(_) | Value::Object(_) => unreachable!(),
    }
}

impl Shapes {
    /// `top` 是事件行本身，它的 `type` 已在位置里。
    fn walk(&mut self, path: &str, value: &Value, top: bool) {
        match value {
            Value::Object(map) => {
                let variants: Vec<String> = DISCRIMINANTS
                    .iter()
                    .filter(|key| !top || **key != "type")
                    .filter_map(|key| Some(format!("{key}={}", map.get(*key)?.as_str()?)))
                    .collect();
                let path = if variants.is_empty() {
                    path.to_owned()
                } else {
                    format!("{path}<{}>", variants.join(","))
                };
                self.objects
                    .entry(path.clone())
                    .or_default()
                    .push(map.keys().cloned().collect());
                for (key, child) in map {
                    let discriminant = DISCRIMINANTS.contains(&key.as_str()) && child.is_string();
                    if !OPAQUE_KEYS.contains(&key.as_str()) && !discriminant {
                        self.walk(&format!("{path}.{key}"), child, false);
                    }
                }
            }
            Value::Array(items) => {
                for item in items {
                    self.walk(&format!("{path}[]"), item, false);
                }
            }
            _ => {
                self.values.insert(format!("{path}: {}", scalar(value)));
            }
        }
    }

    /// `home` 下全部会话的结构。
    pub fn of(home: &Path) -> Shapes {
        let store = ftai_session::SessionStore::new(home);
        let mut shapes = Shapes::default();
        for scanned in store.scan() {
            let loaded = store.load(&scanned.log).unwrap();
            shapes.walk(
                "header",
                &serde_json::to_value(&loaded.header).unwrap(),
                true,
            );
            for event in &loaded.events {
                let line: Value = serde_json::from_str(&event.to_line()).unwrap();
                // 基线带身份，后续只更新单个文件的增量没有基线字段。两种写法都不能只写一半。
                if event.kind == "user/message"
                    && event.data["source"]["kind"] == "agent-instructions"
                {
                    let source = &event.data["source"];
                    if source.get("baseline").is_some() || source.get("baselineIdentity").is_some()
                    {
                        assert_eq!(source["baseline"], true);
                        assert!(source["baselineIdentity"].is_string());
                    } else {
                        assert!(
                            source["changes"]
                                .as_array()
                                .is_some_and(|items| !items.is_empty())
                        );
                    }
                }
                if event.kind.starts_with("plugin:") {
                    let keys = line.as_object().unwrap().keys().cloned().collect();
                    shapes
                        .objects
                        .entry("plugin:*".into())
                        .or_default()
                        .push(keys);
                } else {
                    shapes.walk(&event.kind, &line, true);
                }
            }
        }
        shapes
    }

    /// 与 fixture 对不上的地方，每处一行。
    fn unverified(&self, fixture: &Value) -> Vec<String> {
        let mut problems = Vec::new();
        for (path, seen) in &self.objects {
            let Some(verified) = fixture["objects"].get(path) else {
                problems.push(format!("new position {path}"));
                continue;
            };
            let list = |key: &str| -> BTreeSet<&str> {
                verified[key]
                    .as_array()
                    .unwrap()
                    .iter()
                    .map(|key| key.as_str().unwrap())
                    .collect()
            };
            let (keys, required) = (list("keys"), list("required"));
            for present in seen {
                for key in present.iter().filter(|key| !keys.contains(key.as_str())) {
                    problems.push(format!("new key {path}.{key}"));
                }
                for key in required.iter().filter(|key| !present.contains(**key)) {
                    problems.push(format!("missing key {path}.{key}"));
                }
            }
        }
        let values: BTreeSet<&str> = fixture["values"]
            .as_array()
            .unwrap()
            .iter()
            .map(|value| value.as_str().unwrap())
            .collect();
        for value in self
            .values
            .iter()
            .filter(|value| !values.contains(value.as_str()))
        {
            problems.push(format!("new value {value}"));
        }
        problems.sort();
        problems.dedup();
        problems
    }
}

fn copy(from: &Path, to: &Path) {
    std::fs::create_dir_all(to).unwrap();
    for entry in std::fs::read_dir(from).unwrap().flatten() {
        let target = to.join(entry.file_name());
        if entry.path().is_dir() {
            copy(&entry.path(), &target);
        } else {
            std::fs::copy(entry.path(), target).unwrap();
        }
    }
}

/// 本进程里不重复的名字：留下的会话与记下的结构各放一份，用例之间不互相覆盖。
fn unique() -> String {
    static NEXT: AtomicU64 = AtomicU64::new(0);
    format!(
        "{}-{}",
        std::process::id(),
        NEXT.fetch_add(1, Ordering::Relaxed)
    )
}

/// 用例写完会话后调用：核对写法都在登记过的范围里（见模块说明）。
pub fn check(home: &Path) {
    if let Ok(out) = std::env::var("FTAI_KEEP_SESSIONS") {
        let out = Path::new(&out).join(unique());
        copy(&home.join("sessions"), &out.join("sessions"));
        if home.join("attachments").is_dir() {
            copy(&home.join("attachments"), &out.join("attachments"));
        }
    }
    let shapes = Shapes::of(home);
    if let Ok(out) = std::env::var("FTAI_RECORD_SESSION_SHAPES") {
        let mut lines: Vec<String> = shapes
            .objects
            .iter()
            .flat_map(|(path, seen)| {
                seen.iter().map(move |keys| {
                    format!(
                        "object\t{path}\t{}",
                        keys.iter().cloned().collect::<Vec<_>>().join(",")
                    )
                })
            })
            .collect();
        lines.extend(shapes.values.iter().map(|value| format!("value\t{value}")));
        std::fs::create_dir_all(&out).unwrap();
        std::fs::write(
            Path::new(&out).join(format!("{}.tsv", unique())),
            lines.join("\n"),
        )
        .unwrap();
        return;
    }
    let fixture: Value =
        serde_json::from_str(include_str!("../fixtures/session-shapes.json")).unwrap();
    let problems = shapes.unverified(&fixture);
    assert!(
        problems.is_empty(),
        "sessions use writings that are not in tests/fixtures/session-shapes.json; \
         if the change is intended, update the fixture:\n{}",
        problems.join("\n")
    );
}
