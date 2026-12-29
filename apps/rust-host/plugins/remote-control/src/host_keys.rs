//! 当控制端时认得的被控端：按账号与设备记下用户确认过的长期公钥，存在 `storages/ftai_remote_host_keys.json`。
//!
//! 设备编号由中转给出，握手只保证「对面持有它报的那把私钥」，不保证它就是用户的那台机器。被控端自称「已信任你」或直接
//! 发来就绪都不算数：冒充者同样能这么说。所以没记过的公钥要用户确认（或有添加码的证明）才记下，记过的之后必须一致。

use std::path::Path;

use ftai_storage::{Domain, DomainSpec};
use serde::{Deserialize, Serialize};

pub const DOMAIN: DomainSpec = DomainSpec {
    name: "ftai_remote_host_keys",
    version: 1,
    tables: &[HOSTS],
};
const HOSTS: &str = "hosts";

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Host {
    /// 对方的长期公钥（base64）。
    host_key: String,
}

pub struct HostKeys(Domain<()>);

fn key(user_id: &str, server_id: &str) -> String {
    format!("{user_id}/{server_id}")
}

impl HostKeys {
    pub fn open(storages: &Path) -> anyhow::Result<HostKeys> {
        Ok(HostKeys(Domain::open(storages, DOMAIN, ())?))
    }

    /// 记着的公钥；没记过为 None。读不出时报错，不当成没记过：否则换了身份的设备会被当成第一次连接。
    pub fn get(&self, user_id: &str, server_id: &str) -> anyhow::Result<Option<String>> {
        let host: Option<Host> = self.0.record(HOSTS, &key(user_id, server_id))?;
        Ok(host.map(|host| host.host_key))
    }

    pub fn trust(&self, user_id: &str, server_id: &str, host_key: &str) -> anyhow::Result<()> {
        let host = Host {
            host_key: host_key.to_owned(),
        };
        self.0.put(HOSTS, &key(user_id, server_id), &host)
    }

    pub fn forget(&self, user_id: &str, server_id: &str) -> anyhow::Result<()> {
        self.0.delete(HOSTS, &key(user_id, server_id))
    }
}
