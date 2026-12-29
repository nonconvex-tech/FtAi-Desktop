//! 这个数据目录上登录过没有：退出登录、令牌失效之后也记得，只记有没有，不记是谁。旧版本留下的登录令牌据此判断还能不能导入
//! （[`crate::FtaiAccount::import_legacy_token`]）：它只用来省去第一次登录，用户退出过的账号不能靠它再登回来。

use std::path::Path;

use ftai_remote::{ErrorCategory, RemoteError, UserAction};
use ftai_storage::{Domain, DomainSpec, storages_dir};
use serde::{Deserialize, Serialize};

const DOMAIN: DomainSpec = DomainSpec {
    name: "ftai_account_sign_ins",
    version: 1,
    tables: &[],
};

#[derive(Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Stored {
    signed_in: bool,
}

pub(crate) struct SignIns(anyhow::Result<Domain<Stored>>);

impl SignIns {
    pub(crate) fn open(home: &Path) -> SignIns {
        SignIns(Domain::open(&storages_dir(home), DOMAIN, Stored::default()))
    }

    /// 记下登录过。写不进去不挡登录，下次启动见到保存的令牌时再记。
    pub(crate) fn remember(&self) {
        let saved = match &self.0 {
            Ok(domain) => domain.global().and_then(|stored| {
                if stored.signed_in {
                    return Ok(());
                }
                domain.set_global(&Stored { signed_in: true })
            }),
            Err(error) => Err(anyhow::anyhow!("{error:#}")),
        };
        if let Err(error) = saved {
            tracing::warn!("ftai-account: could not record the sign-in: {error:#}");
        }
    }

    /// 登录过没有。读不出来时报错，不当作没有。
    pub(crate) fn any(&self) -> Result<bool, RemoteError> {
        self.0
            .as_ref()
            .map_err(|error| format!("{error:#}"))
            .and_then(|domain| domain.global().map_err(|error| format!("{error:#}")))
            .map(|stored| stored.signed_in)
            .map_err(|cause| {
                RemoteError::new(
                    "ftai-account/sign-in-record",
                    "could not read whether this installation has signed in before",
                )
                .classified(ErrorCategory::Storage, &[UserAction::Retry])
                .caused_by(cause)
            })
    }
}
