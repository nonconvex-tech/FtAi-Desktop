//! Windows 的凭据（[`WindowsKeyring`]）：宿主自己读写凭据管理器，不经桌面端主进程（credentials.rs，macOS 用）。
//!
//! 凭据管理器的条目属于登录用户，不像 macOS 的钥匙串条目那样只信任创建它的应用，由哪个可执行文件读写都一样。旧版本用的
//! `@napi-rs/keyring` 原生模块动态依赖 VCRUNTIME140.dll，没装 Visual C++ 运行库的系统上加载不了，登录随之失败；宿主静态链接
//! C 运行库，没有这层依赖。
//!
//! 已有的条目由 `@napi-rs/keyring` 2.1.0 写下，它在 Windows 上用的就是 `windows-native-keyring-store` 的默认配置。这里用同一个
//! crate 的同一版本与同一份配置，条目名、编码与保留方式都相同，两边写下的条目互相可读。

use std::sync::Arc;

use ftai_plugin_credentials_keyring::keyring::{HostKeyring, KeyringEntry};
use ftai_plugin_credentials_keyring::store::{StoreUnusable, Unusable};
use futures::future::BoxFuture;
use keyring_core::api::CredentialStoreApi;
use keyring_core::{Entry, Error};
use windows_native_keyring_store::Store;

/// 凭据管理器里的钥匙串。
pub struct WindowsKeyring {
    store: Arc<Store>,
}

impl WindowsKeyring {
    pub fn new() -> anyhow::Result<WindowsKeyring> {
        Ok(WindowsKeyring {
            store: Store::new()?,
        })
    }

    /// 在阻塞线程上对一个条目做一次操作：凭据管理器的接口是同步的，会等系统的凭据服务。
    fn run<T: Send + 'static>(
        &self,
        op: &'static str,
        address: KeyringEntry,
        action: impl FnOnce(&Entry) -> keyring_core::Result<T> + Send + 'static,
    ) -> BoxFuture<'static, anyhow::Result<T>> {
        let store = self.store.clone();
        Box::pin(async move {
            tokio::task::spawn_blocking(move || {
                let entry = store.build(&address.service, &address.account, None)?;
                action(&entry)
            })
            .await?
            // 只留说明文字：编码错误的错误值里带着条目的原始内容，不能随错误链传出去
            .map_err(|error| {
                let detail = format!("keyring {op} failed: {error}");
                match error {
                    // 系统的凭据服务整个用不了（如没有登录会话、服务停了），不是这一条的问题
                    Error::PlatformFailure(_) | Error::NoStorageAccess(_) => {
                        anyhow::Error::new(StoreUnusable {
                            why: Unusable::System,
                            detail,
                        })
                    }
                    _ => anyhow::anyhow!(detail),
                }
            })
        })
    }
}

impl HostKeyring for WindowsKeyring {
    fn get(&self, entry: KeyringEntry) -> BoxFuture<'static, anyhow::Result<Option<String>>> {
        self.run("get", entry, |entry| match entry.get_password() {
            Ok(value) => Ok(Some(value)),
            Err(Error::NoEntry) => Ok(None),
            Err(error) => Err(error),
        })
    }

    fn set(&self, entry: KeyringEntry, value: String) -> BoxFuture<'static, anyhow::Result<()>> {
        self.run("set", entry, move |entry| entry.set_password(&value))
    }

    fn delete(&self, entry: KeyringEntry) -> BoxFuture<'static, anyhow::Result<bool>> {
        self.run("delete", entry, |entry| match entry.delete_credential() {
            Ok(()) => Ok(true),
            Err(Error::NoEntry) => Ok(false),
            Err(error) => Err(error),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 凭据管理器一个条目的内容上限是 2560 字节，值按 UTF-16 存，即 1280 个编码单元。
    const MAX_UNITS: usize = 1280;

    /// 取、写、删的往返，以及没有条目与超长时的结果。条目名带进程号，不碰已有的条目。
    #[tokio::test]
    #[ignore = "读写当前用户真实的凭据管理器，只能在 Windows 的登录会话里手动跑"]
    async fn entries_round_trip_through_the_credential_manager() {
        let keyring = WindowsKeyring::new().unwrap();
        let entry = |account: &str| KeyringEntry {
            service: format!("ftai-host-test:{}", std::process::id()),
            account: account.to_owned(),
        };
        for (account, value) in [
            ("ref:ASCII", "sk-0123456789".to_owned()),
            ("ref:中文账号", "中文凭据 🔑".to_owned()),
            ("record:longest", "x".repeat(MAX_UNITS)),
        ] {
            let entry = entry(account);
            assert_eq!(keyring.get(entry.clone()).await.unwrap(), None);
            assert!(!keyring.delete(entry.clone()).await.unwrap());
            keyring.set(entry.clone(), "old".to_owned()).await.unwrap();
            keyring.set(entry.clone(), value.clone()).await.unwrap();
            assert_eq!(keyring.get(entry.clone()).await.unwrap(), Some(value));
            assert!(keyring.delete(entry.clone()).await.unwrap());
            assert_eq!(keyring.get(entry).await.unwrap(), None);
        }
        // 超长时报错，不截断着写进去
        let entry = entry("record:too-long");
        assert!(
            keyring
                .set(entry.clone(), "x".repeat(MAX_UNITS + 1))
                .await
                .is_err()
        );
        assert_eq!(keyring.get(entry).await.unwrap(), None);
    }
}
