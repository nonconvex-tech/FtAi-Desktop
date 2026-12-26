//! 哪些能力共享给哪台被控端：按账号与设备分开存在 `storages/ftai_remote_peer_shares.json`，没存过就是全关。
//!
//! 授权绑在对方的长期公钥上。设备编号由中转给出，只凭它，中转就能把另一台机器（或它自己）冒充成用户授权过的那台；端到端
//! 加密只保证内容不被旁听，不保证对面是谁。所以打开共享时记下当时连着的那把公钥，之后公钥不同就当没授权，要用户重新打开。

use std::collections::BTreeSet;
use std::path::Path;

use ftai_storage::{Domain, DomainSpec};
use serde::{Deserialize, Serialize};

pub const DOMAIN: DomainSpec = DomainSpec {
    name: "ftai_remote_peer_shares",
    version: 1,
    tables: &[SHARES],
};
const SHARES: &str = "shares";

/// 一个账号给一台设备的授权。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Share {
    pub user_id: String,
    pub server_id: String,
    /// 打开共享时对方的长期公钥（base64）。
    pub host_key: String,
    pub capabilities: BTreeSet<String>,
}

impl Share {
    /// 对面是 `host_key` 时能不能用这项能力。
    pub fn allows(&self, host_key: &str, capability: &str) -> bool {
        self.host_key == host_key && self.capabilities.contains(capability)
    }
}

pub struct PeerShares(Domain<()>);

fn key(user_id: &str, server_id: &str) -> String {
    format!("{user_id}/{server_id}")
}

impl PeerShares {
    pub fn open(storages: &Path) -> anyhow::Result<PeerShares> {
        Ok(PeerShares(Domain::open(storages, DOMAIN, ())?))
    }

    /// 读不出时按没授权。
    pub fn get(&self, user_id: &str, server_id: &str) -> Option<Share> {
        self.0
            .record(SHARES, &key(user_id, server_id))
            .unwrap_or_else(|error| {
                tracing::warn!("remote-control: could not read a peer share: {error:#}");
                None
            })
    }

    /// 这个账号给过授权的全部设备。
    pub fn of_user(&self, user_id: &str) -> Vec<Share> {
        self.0
            .records::<Share>(SHARES)
            .unwrap_or_else(|error| {
                tracing::warn!("remote-control: could not read peer shares: {error:#}");
                Vec::new()
            })
            .into_iter()
            .map(|(_, share)| share)
            .filter(|share| share.user_id == user_id)
            .collect()
    }

    /// 打开一项。对方的公钥与存着的不同时，以前打开的都作废，只剩这一项。
    pub fn enable(
        &self,
        user_id: &str,
        server_id: &str,
        host_key: &str,
        capability: &str,
    ) -> anyhow::Result<()> {
        let mut share = self
            .get(user_id, server_id)
            .filter(|share| share.host_key == host_key)
            .unwrap_or_else(|| Share {
                user_id: user_id.to_owned(),
                server_id: server_id.to_owned(),
                host_key: host_key.to_owned(),
                capabilities: BTreeSet::new(),
            });
        share.capabilities.insert(capability.to_owned());
        self.0.put(SHARES, &key(user_id, server_id), &share)
    }

    /// 关上一项；一项都不剩时删掉记录。
    pub fn disable(&self, user_id: &str, server_id: &str, capability: &str) -> anyhow::Result<()> {
        let Some(mut share) = self.get(user_id, server_id) else {
            return Ok(());
        };
        share.capabilities.remove(capability);
        if share.capabilities.is_empty() {
            return self.forget(user_id, server_id);
        }
        self.0.put(SHARES, &key(user_id, server_id), &share)
    }

    /// 不再认识这台设备：授权全部删掉，以后再添加要重新打开。
    pub fn forget(&self, user_id: &str, server_id: &str) -> anyhow::Result<()> {
        self.0.delete(SHARES, &key(user_id, server_id))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn shares() -> (tempfile::TempDir, PeerShares) {
        let dir = tempfile::tempdir().unwrap();
        let shares = PeerShares::open(dir.path()).unwrap();
        (dir, shares)
    }

    fn allowed(shares: &PeerShares, user: &str, server: &str, host: &str, id: &str) -> bool {
        shares
            .get(user, server)
            .is_some_and(|share| share.allows(host, id))
    }

    #[test]
    fn a_share_holds_only_for_its_account_device_capability_and_host_key() {
        let (dir, shares) = shares();
        shares.enable("alice", "server", "key-1", "notes").unwrap();
        let reopened = PeerShares::open(dir.path()).unwrap();
        assert!(allowed(&reopened, "alice", "server", "key-1", "notes"));
        assert!(!allowed(&reopened, "bob", "server", "key-1", "notes"));
        assert!(!allowed(&reopened, "alice", "other", "key-1", "notes"));
        assert!(!allowed(&reopened, "alice", "server", "key-1", "mail"));
        assert!(!allowed(&reopened, "alice", "server", "key-2", "notes"));
    }

    #[test]
    fn enabling_under_a_new_host_key_drops_what_the_old_key_was_given() {
        let (_dir, shares) = shares();
        shares.enable("alice", "server", "key-1", "notes").unwrap();
        shares.enable("alice", "server", "key-2", "mail").unwrap();
        assert!(allowed(&shares, "alice", "server", "key-2", "mail"));
        assert!(!allowed(&shares, "alice", "server", "key-2", "notes"));
        assert!(!allowed(&shares, "alice", "server", "key-1", "notes"));
    }

    #[test]
    fn turning_off_the_last_capability_or_forgetting_the_device_removes_the_record() {
        let (_dir, shares) = shares();
        shares.enable("alice", "server", "key", "notes").unwrap();
        shares.enable("alice", "server", "key", "mail").unwrap();
        shares.disable("alice", "server", "notes").unwrap();
        assert!(!allowed(&shares, "alice", "server", "key", "notes"));
        assert!(allowed(&shares, "alice", "server", "key", "mail"));
        shares.disable("alice", "server", "mail").unwrap();
        assert_eq!(shares.get("alice", "server"), None);

        shares.enable("alice", "server", "key", "notes").unwrap();
        shares.forget("alice", "server").unwrap();
        assert!(shares.of_user("alice").is_empty());
    }
}
