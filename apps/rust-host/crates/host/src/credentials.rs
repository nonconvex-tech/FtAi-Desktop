//! 打包版的凭据存在哪里（`credentials-keyring`，组合那一行见 lib.rs 的 `credentials`）。Windows 上宿主自己读写凭据管理器，见
//! windows_keyring.rs；macOS 上由桌面端主进程代办，两件事都经 broker.rs 请求它（主进程侧 `apps/electron/main/credentials/`）：
//!
//! - [`DesktopVault`]：主进程用系统的加密保管的一个文件，放在数据目录里；
//! - [`LegacyKeychain`]：旧版本逐条写在钥匙串里的条目，搬过来之后清掉。
//!
//! 钥匙串条目与系统的加密密钥都只信任创建它们的应用，宿主是另一个可执行文件，自己读会弹授权框。

use std::path::PathBuf;

use ftai_plugin_credentials_keyring::keyring::{HostKeyring, KeyringEntry};
use ftai_plugin_credentials_keyring::store::{StoreUnusable, Unusable};
use futures::FutureExt;
use futures::future::BoxFuture;
use serde_json::{Map, Value, json};

use crate::broker::{self, RequestError};

/// 主进程加密的凭据文件。没有主进程（命令行起的后台服务）时整个用不了。
pub struct DesktopVault {
    pub dir: PathBuf,
}

/// 请求主进程。存放处整个用不了时是 [`StoreUnusable`]。
async fn ask(method: &'static str, params: Value) -> anyhow::Result<Value> {
    if !broker::connected() {
        return Err(anyhow::Error::new(StoreUnusable {
            why: Unusable::System,
            detail: "only the desktop app can open it".to_owned(),
        }));
    }
    broker::request(method, params).await.map_err(|error| {
        let why = match error.downcast_ref::<RequestError>() {
            Some(error) => match error.code.as_deref() {
                Some("credentials/locked") => Unusable::Locked,
                Some("credentials/unavailable") => Unusable::System,
                _ => return anyhow::anyhow!("{error}"),
            },
            None => return error,
        };
        anyhow::Error::new(StoreUnusable {
            why,
            detail: format!("{error:#}"),
        })
    })
}

fn text(answer: &Value) -> Option<String> {
    answer.get("value")?.as_str().map(str::to_owned)
}

fn deleted(answer: &Value) -> bool {
    answer.get("deleted").and_then(Value::as_bool) == Some(true)
}

impl HostKeyring for DesktopVault {
    fn get(&self, entry: KeyringEntry) -> BoxFuture<'static, anyhow::Result<Option<String>>> {
        async move {
            let answer = ask("credentials.read", json!({ "key": entry.key() })).await?;
            Ok(text(&answer))
        }
        .boxed()
    }

    fn set(&self, entry: KeyringEntry, value: String) -> BoxFuture<'static, anyhow::Result<()>> {
        self.set_many(vec![(entry, value)])
    }

    fn delete(&self, entry: KeyringEntry) -> BoxFuture<'static, anyhow::Result<bool>> {
        async move {
            let answer = ask("credentials.delete", json!({ "key": entry.key() })).await?;
            Ok(deleted(&answer))
        }
        .boxed()
    }

    fn open(&self) -> BoxFuture<'static, anyhow::Result<()>> {
        let params = json!({ "dir": self.dir });
        async move { ask("credentials.open", params).await.map(|_| ()) }.boxed()
    }

    fn set_many(
        &self,
        entries: Vec<(KeyringEntry, String)>,
    ) -> BoxFuture<'static, anyhow::Result<()>> {
        let entries: Map<String, Value> = entries
            .into_iter()
            .map(|(entry, value)| (entry.key(), Value::String(value)))
            .collect();
        async move {
            ask("credentials.write", json!({ "entries": entries }))
                .await
                .map(|_| ())
        }
        .boxed()
    }

    fn start_over(&self) -> BoxFuture<'static, anyhow::Result<()>> {
        async { ask("credentials.startOver", Value::Null).await.map(|_| ()) }.boxed()
    }
}

/// 旧版本写在钥匙串里的条目。
#[cfg(target_os = "macos")]
pub struct LegacyKeychain;

#[cfg(target_os = "macos")]
impl ftai_plugin_credentials_keyring::migrate::LegacyKeyring for LegacyKeychain {
    /// 只列名字、不取机密，宿主自己就能列，不弹授权框，钥匙串锁着时也列得出。
    fn accounts(&self, service: String) -> BoxFuture<'static, anyhow::Result<Vec<String>>> {
        async move { tokio::task::spawn_blocking(move || accounts(&service)).await? }.boxed()
    }

    fn read(&self, entry: KeyringEntry) -> BoxFuture<'static, anyhow::Result<Option<String>>> {
        async move {
            Ok(text(
                &ask("legacy.read", serde_json::to_value(entry)?).await?,
            ))
        }
        .boxed()
    }

    fn delete(&self, entry: KeyringEntry) -> BoxFuture<'static, anyhow::Result<bool>> {
        async move {
            Ok(deleted(
                &ask("legacy.delete", serde_json::to_value(entry)?).await?,
            ))
        }
        .boxed()
    }
}

#[cfg(target_os = "macos")]
fn accounts(service: &str) -> anyhow::Result<Vec<String>> {
    use security_framework::item::{ItemClass, ItemSearchOptions, Limit};

    /// `errSecItemNotFound`
    const NOT_FOUND: i32 = -25300;
    let found = ItemSearchOptions::new()
        .class(ItemClass::generic_password())
        .service(service)
        .load_attributes(true)
        .limit(Limit::All)
        .search();
    let items = match found {
        Ok(items) => items,
        Err(error) if error.code() == NOT_FOUND => return Ok(Vec::new()),
        Err(error) => return Err(error.into()),
    };
    items
        .iter()
        .map(|item| {
            // `kSecAttrAccount`
            item.simplify_dict()
                .and_then(|mut attributes| attributes.remove("acct"))
                .ok_or_else(|| anyhow::anyhow!("a keychain item has no account name"))
        })
        .collect()
}

#[cfg(all(test, target_os = "macos"))]
mod tests {
    use super::*;

    /// 中文与表情的条目名原样列出，没有条目的 service 是空的。条目由测试自己建、自己删，名字带进程号。
    #[test]
    #[ignore = "读写当前用户真实的钥匙串，手动跑"]
    fn accounts_are_listed_without_reading_secrets() {
        use security_framework::passwords::{delete_generic_password, set_generic_password};

        let service = format!("ftai-host-test:{}", std::process::id());
        assert!(accounts(&service).unwrap().is_empty());
        let names = ["record:mcp/a", "ref:TOKEN", "中文🔑"];
        for name in names {
            set_generic_password(&service, name, b"secret").unwrap();
        }
        let mut found = accounts(&service).unwrap();
        for name in names {
            delete_generic_password(&service, name).unwrap();
        }
        found.sort();
        assert_eq!(found, names);
        assert!(accounts(&service).unwrap().is_empty());
    }
}
