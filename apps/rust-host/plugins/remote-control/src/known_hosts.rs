//! 当控制端时认得的被控端：按账号与设备记下用户确认过的长期公钥，与共享给它的本机能力，存在
//! `storages/ftai_remote_known_hosts.json`。
//!
//! 设备编号由中转给出，握手只保证「对面持有它报的那把私钥」，不保证它就是用户的那台机器。被控端自称「已信任你」或直接
//! 发来就绪都不算数：冒充者同样能这么说。所以没记过的公钥要用户确认（或有添加码的证明）才记下，记过的之后必须一致。
//!
//! 共享的授权与公钥在同一条记录里：公钥不同就不是用户授权过的那台机器，换公钥时整条换掉，以前打开的共享随之作废，
//! 要用户重新打开。

use std::collections::BTreeSet;
use std::path::Path;

use ftai_storage::{Domain, DomainSpec};
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};

pub const DOMAIN: DomainSpec = DomainSpec {
    name: "ftai_remote_known_hosts",
    version: 1,
    tables: &[HOSTS],
};
const HOSTS: &str = "hosts";

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KnownHost {
    pub user_id: String,
    pub server_id: String,
    /// 对方的长期公钥（base64）。
    pub host_key: String,
    /// 用户共享给它的能力。
    pub shared: BTreeSet<String>,
}

pub struct KnownHosts {
    domain: Domain<()>,
    /// 读出、改完再写回的操作一次一个：打开共享时恰好换了公钥，不能把旧公钥写回去。
    editing: Mutex<()>,
}

fn key(user_id: &str, server_id: &str) -> String {
    format!("{user_id}/{server_id}")
}

impl KnownHosts {
    pub fn open(storages: &Path) -> anyhow::Result<KnownHosts> {
        Ok(KnownHosts {
            domain: Domain::open(storages, DOMAIN, ())?,
            editing: Mutex::new(()),
        })
    }

    /// 没记过为 None。读不出时报错，不当成没记过：否则换了身份的设备会被当成第一次连接。
    pub fn get(&self, user_id: &str, server_id: &str) -> anyhow::Result<Option<KnownHost>> {
        self.domain.record(HOSTS, &key(user_id, server_id))
    }

    /// 用户确认了这把公钥。记着的就是它时不动，共享留着；换了一把时从没有共享开始。
    pub fn trust(&self, user_id: &str, server_id: &str, host_key: &str) -> anyhow::Result<()> {
        let _editing = self.editing.lock();
        if self
            .get(user_id, server_id)?
            .is_some_and(|host| host.host_key == host_key)
        {
            return Ok(());
        }
        self.put(&KnownHost {
            user_id: user_id.to_owned(),
            server_id: server_id.to_owned(),
            host_key: host_key.to_owned(),
            shared: BTreeSet::new(),
        })
    }

    /// 不再认得这台设备：公钥与共享一起删掉，以后再连按第一次处理。
    pub fn forget(&self, user_id: &str, server_id: &str) -> anyhow::Result<()> {
        let _editing = self.editing.lock();
        self.domain.delete(HOSTS, &key(user_id, server_id))
    }

    /// 打开一项共享。记着的公钥已经不是 `host_key` 时不改，返回 false。
    pub fn share(
        &self,
        user_id: &str,
        server_id: &str,
        host_key: &str,
        capability: &str,
    ) -> anyhow::Result<bool> {
        let _editing = self.editing.lock();
        let Some(mut host) = self
            .get(user_id, server_id)?
            .filter(|host| host.host_key == host_key)
        else {
            return Ok(false);
        };
        host.shared.insert(capability.to_owned());
        self.put(&host)?;
        Ok(true)
    }

    /// 关上一项共享。
    pub fn unshare(&self, user_id: &str, server_id: &str, capability: &str) -> anyhow::Result<()> {
        let _editing = self.editing.lock();
        let Some(mut host) = self.get(user_id, server_id)? else {
            return Ok(());
        };
        host.shared.remove(capability);
        self.put(&host)
    }

    /// 共享给持有 `host_key` 的这台设备的能力；不认得这把公钥、或读不出时一项也没有。
    pub fn shared_with(&self, user_id: &str, server_id: &str, host_key: &str) -> BTreeSet<String> {
        match self.get(user_id, server_id) {
            Ok(Some(host)) if host.host_key == host_key => host.shared,
            Ok(_) => BTreeSet::new(),
            Err(error) => {
                tracing::warn!("remote-control: could not read a known host: {error:#}");
                BTreeSet::new()
            }
        }
    }

    /// 这个账号正共享着能力的全部设备。
    pub fn sharing(&self, user_id: &str) -> Vec<KnownHost> {
        self.domain
            .records::<KnownHost>(HOSTS)
            .unwrap_or_else(|error| {
                tracing::warn!("remote-control: could not read the known hosts: {error:#}");
                Vec::new()
            })
            .into_iter()
            .map(|(_, host)| host)
            .filter(|host| host.user_id == user_id && !host.shared.is_empty())
            .collect()
    }

    fn put(&self, host: &KnownHost) -> anyhow::Result<()> {
        self.domain
            .put(HOSTS, &key(&host.user_id, &host.server_id), host)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn hosts() -> (tempfile::TempDir, KnownHosts) {
        let dir = tempfile::tempdir().unwrap();
        let hosts = KnownHosts::open(dir.path()).unwrap();
        (dir, hosts)
    }

    fn shared(hosts: &KnownHosts, user: &str, server: &str, host: &str, id: &str) -> bool {
        hosts.shared_with(user, server, host).contains(id)
    }

    #[test]
    fn a_share_holds_only_for_its_account_device_capability_and_host_key() {
        let (dir, hosts) = hosts();
        hosts.trust("alice", "server", "key-1").unwrap();
        assert!(hosts.share("alice", "server", "key-1", "notes").unwrap());
        let reopened = KnownHosts::open(dir.path()).unwrap();
        assert!(shared(&reopened, "alice", "server", "key-1", "notes"));
        assert!(!shared(&reopened, "bob", "server", "key-1", "notes"));
        assert!(!shared(&reopened, "alice", "other", "key-1", "notes"));
        assert!(!shared(&reopened, "alice", "server", "key-1", "mail"));
        assert!(!shared(&reopened, "alice", "server", "key-2", "notes"));
    }

    #[test]
    fn trusting_another_key_starts_without_shares_and_trusting_the_same_one_keeps_them() {
        let (_dir, hosts) = hosts();
        hosts.trust("alice", "server", "key-1").unwrap();
        hosts.share("alice", "server", "key-1", "notes").unwrap();
        hosts.trust("alice", "server", "key-1").unwrap();
        assert!(shared(&hosts, "alice", "server", "key-1", "notes"));

        hosts.trust("alice", "server", "key-2").unwrap();
        assert!(!shared(&hosts, "alice", "server", "key-1", "notes"));
        assert!(!shared(&hosts, "alice", "server", "key-2", "notes"));
        assert!(hosts.sharing("alice").is_empty());
    }

    #[test]
    fn only_the_trusted_key_can_be_shared_with() {
        let (_dir, hosts) = hosts();
        assert!(!hosts.share("alice", "server", "key-1", "notes").unwrap());
        assert_eq!(hosts.get("alice", "server").unwrap(), None);
        hosts.trust("alice", "server", "key-2").unwrap();
        assert!(!hosts.share("alice", "server", "key-1", "notes").unwrap());
        let host = hosts.get("alice", "server").unwrap().unwrap();
        assert!(host.host_key == "key-2" && host.shared.is_empty());
    }

    #[test]
    fn turning_off_a_share_keeps_the_trust_and_forgetting_the_device_drops_both() {
        let (_dir, hosts) = hosts();
        hosts.trust("alice", "server", "key").unwrap();
        hosts.share("alice", "server", "key", "notes").unwrap();
        hosts.share("alice", "server", "key", "mail").unwrap();
        hosts.unshare("alice", "server", "notes").unwrap();
        assert!(!shared(&hosts, "alice", "server", "key", "notes"));
        assert!(shared(&hosts, "alice", "server", "key", "mail"));
        hosts.unshare("alice", "server", "mail").unwrap();
        assert!(hosts.sharing("alice").is_empty());
        assert!(hosts.get("alice", "server").unwrap().is_some());

        hosts.share("alice", "server", "key", "notes").unwrap();
        hosts.forget("alice", "server").unwrap();
        assert_eq!(hosts.get("alice", "server").unwrap(), None);
    }
}
