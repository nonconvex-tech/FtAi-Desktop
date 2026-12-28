//! 从服务端拿到的最近一次有效的结果：登录者的资料、模型清单与配置。断网、超时或服务端出错时照它继续，不把用户当成没登录，也不清空
//! 模型。
//!
//! 只有带着同一个登录令牌的结果才用得上：文件里记着令牌的摘要（不记令牌），对不上就当没有。换了登录主体（用户或公司）时，
//! 清单与配置随之作废，它们是按主体下发的。退出登录、令牌被服务端否定时整份删掉。

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

use ftai_atomic_write::{Loaded, Rejected, WriteOptions, load, write_file_atomic};
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};

use crate::types::FtaiUser;

const FILE: &str = "account-snapshot.json";
const VERSION: u64 = 1;

#[derive(Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Stored {
    version: u64,
    token_digest: String,
    user: FtaiUser,
    #[serde(default)]
    values: BTreeMap<String, Value>,
}

struct State {
    stored: Option<Stored>,
    /// 文件读不了或由更新的版本写下时为 false：这次运行只记在内存里，不动它。
    writable: bool,
}

pub(crate) struct Snapshot {
    path: PathBuf,
    state: Mutex<State>,
}

impl Snapshot {
    pub(crate) fn open(home: &Path) -> Snapshot {
        let path = home.join(FILE);
        let (stored, writable) = match load(&path, parse) {
            Loaded::Ok(stored) => (Some(stored), true),
            Loaded::Missing | Loaded::Recovered { .. } => (None, true),
            Loaded::ReadOnly(_) => (None, false),
        };
        Snapshot {
            path,
            state: Mutex::new(State { stored, writable }),
        }
    }

    /// 这个令牌最近一次核对到的登录者。
    pub(crate) fn user(&self, token: &str) -> Option<FtaiUser> {
        self.with(token, |stored| Some(stored.user.clone()))
    }

    /// 核对过的登录者。`previous` 是换发之前的令牌：同一主体换了令牌时，记下的清单接着用。
    pub(crate) fn keep_user(&self, token: &str, user: &FtaiUser, previous: Option<&str>) {
        self.update(|stored| {
            let values = stored
                .filter(|stored| {
                    let known = stored.token_digest == digest(token)
                        || previous.is_some_and(|token| stored.token_digest == digest(token));
                    known && subject(&stored.user) == subject(user)
                })
                .map(|stored| stored.values)
                .unwrap_or_default();
            Some(Stored {
                version: VERSION,
                token_digest: digest(token),
                user: user.clone(),
                values,
            })
        });
    }

    pub(crate) fn value(&self, token: &str, key: &str) -> Option<Value> {
        self.with(token, |stored| stored.values.get(key).cloned())
    }

    /// 记下一项按登录主体下发的结果。这期间换了令牌时丢掉：它属于上一个身份。
    pub(crate) fn keep(&self, token: &str, key: &str, value: Value) {
        self.update(|stored| {
            let mut stored = stored?;
            if stored.token_digest == digest(token) {
                stored.values.insert(key.to_owned(), value);
            }
            Some(stored)
        });
    }

    pub(crate) fn clear(&self) {
        self.update(|_| None);
    }

    fn with<T>(&self, token: &str, read: impl FnOnce(&Stored) -> Option<T>) -> Option<T> {
        let state = self.state.lock();
        let stored = state.stored.as_ref()?;
        (stored.token_digest == digest(token)).then(|| read(stored))?
    }

    /// 改内存里的一份，变了再写文件。写不进去只影响下次启动，这次照常用。
    fn update(&self, change: impl FnOnce(Option<Stored>) -> Option<Stored>) {
        let mut state = self.state.lock();
        let next = change(state.stored.clone());
        if next == state.stored {
            return;
        }
        state.stored = next;
        if !state.writable {
            return;
        }
        let written = match &state.stored {
            None => match std::fs::remove_file(&self.path) {
                Err(error) if error.kind() != std::io::ErrorKind::NotFound => Err(error.into()),
                _ => Ok(()),
            },
            Some(stored) => serde_json::to_vec(stored)
                .map_err(anyhow::Error::from)
                .and_then(|bytes| {
                    // 里面有用户的姓名与邮箱
                    let options = WriteOptions {
                        mode: 0o600,
                        dir_mode: None,
                    };
                    Ok(write_file_atomic(&self.path, &bytes, options)?)
                }),
        };
        if let Err(error) = written {
            tracing::warn!("ftai-account: could not save the account snapshot: {error:#}");
        }
    }
}

fn parse(bytes: &[u8]) -> Result<Stored, Rejected> {
    let corrupt = |error: serde_json::Error| Rejected::Corrupt(error.to_string());
    let value: Value = serde_json::from_slice(bytes).map_err(corrupt)?;
    match value.get("version").and_then(Value::as_u64) {
        Some(version) if version > VERSION => Err(Rejected::Newer(version)),
        _ => serde_json::from_value(value).map_err(corrupt),
    }
}

fn subject(user: &FtaiUser) -> (&str, Option<&str>) {
    (&user.id, user.active_company_id.as_deref())
}

fn digest(token: &str) -> String {
    format!("{:x}", Sha256::digest(token.as_bytes()))
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    fn user(id: &str, company: Option<&str>) -> FtaiUser {
        FtaiUser {
            id: id.into(),
            name: "Ann".into(),
            email: "ann@example.com".into(),
            avatar: None,
            signature: None,
            active_company_id: company.map(str::to_owned),
            available_companies: Vec::new(),
        }
    }

    #[test]
    fn a_result_is_only_used_with_the_token_it_came_with() {
        let dir = tempfile::tempdir().unwrap();
        let snapshot = Snapshot::open(dir.path());
        snapshot.keep("t1", "models", json!(["early"]));
        assert_eq!(snapshot.value("t1", "models"), None);
        snapshot.keep_user("t1", &user("u1", None), None);
        snapshot.keep("t1", "models", json!(["a"]));
        // 换了令牌才到的结果属于上一个身份
        snapshot.keep("t0", "models", json!(["late"]));

        let reopened = Snapshot::open(dir.path());
        assert_eq!(reopened.user("t1"), Some(user("u1", None)));
        assert_eq!(reopened.value("t1", "models"), Some(json!(["a"])));
        assert_eq!(reopened.user("t2"), None);
        assert_eq!(reopened.value("t2", "models"), None);
        let text = std::fs::read_to_string(dir.path().join(FILE)).unwrap();
        assert!(!text.contains("\"t1\""));

        reopened.clear();
        assert_eq!(Snapshot::open(dir.path()).user("t1"), None);
    }

    /// 同一主体换发令牌时清单接着用；换了公司或换了人时作废。
    #[test]
    fn lists_follow_the_subject_across_a_rotated_token() {
        let dir = tempfile::tempdir().unwrap();
        let snapshot = Snapshot::open(dir.path());
        snapshot.keep_user("t1", &user("u1", None), None);
        snapshot.keep("t1", "models", json!(["a"]));
        snapshot.keep_user("t2", &user("u1", None), Some("t1"));
        assert_eq!(snapshot.value("t2", "models"), Some(json!(["a"])));
        snapshot.keep_user("t3", &user("u1", Some("9")), Some("t2"));
        assert_eq!(snapshot.value("t3", "models"), None);
        snapshot.keep("t3", "models", json!(["b"]));
        // 不是由它换发来的令牌
        snapshot.keep_user("t4", &user("u1", Some("9")), None);
        assert_eq!(snapshot.value("t4", "models"), None);
    }

    #[test]
    fn a_damaged_file_starts_over_and_a_newer_one_is_left_untouched() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(FILE);
        std::fs::write(&path, "{").unwrap();
        let snapshot = Snapshot::open(dir.path());
        snapshot.keep_user("t1", &user("u1", None), None);
        assert!(Snapshot::open(dir.path()).user("t1").is_some());

        let newer = r#"{"version":2}"#;
        std::fs::write(&path, newer).unwrap();
        let snapshot = Snapshot::open(dir.path());
        snapshot.keep_user("t1", &user("u1", None), None);
        // 这次运行照常记得
        assert!(snapshot.user("t1").is_some());
        assert_eq!(std::fs::read_to_string(&path).unwrap(), newer);
    }
}
