//! 远程控制的开关与配对方式（docs/rust-host/remote-control.md「开关、配对与添加码」）。
//!
//! - 开关就是「功能与插件」里这一行的开关「允许远程控制这台电脑」，由宿主记着（`ftai_ext::switch`，按组合名 [`crate::NAME`]），
//!   插件常驻、跟随它连接或断开（[`crate::service`]）。「功能与插件」页、命令行的 `ftai remote-control on | off` 与插件自己的
//!   `turnOn`、`turnOff` 改的都是它；宿主没提供时按关着。`ftaiRemoteControl` 命名空间只在本机的宿主协议上，手机改不了。
//! - 配对方式（连接到这台电脑要不要在本机确认配对）是一项普通设置：关着时也能改，开着时当场生效，默认要。存在
//!   `storages/ftai_remote_control_switch.json`（0.12 没有这个文件；文件名沿用它还存着本机开关的时候）。
//! - 以前插件里另有本机开关，存在同一个文件的 `enabled`：现在只在升级时读，给宿主定这一行的初值（[`in_use_before_upgrade`]），
//!   插件不再按它连接。改配对方式时照样写上 `enabled: false`，只为装回以前的版本（0.14.7～0.14.10 要求这一项必填）时文件
//!   还读得出：那时远程控制是关着的，用户在旧版里再打开即可。

use std::path::Path;
use std::sync::Mutex;

use ftai_storage::{Domain, DomainSpec};
use serde::{Deserialize, Serialize};
use ts_rs::TS;

pub const PAIRING_DOMAIN: DomainSpec = DomainSpec {
    name: "ftai_remote_control_switch",
    version: 1,
    tables: &[],
};

/// 连接到这台机器要不要在本机确认配对。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(rename = "RemotePairingMode")]
pub enum PairingMode {
    /// 新设备要在本机输入手机上显示的验证码确认，确认过的记进已配对名单，之后免确认。
    #[serde(rename = "required")]
    Required,
    /// 同账号的设备直接连上，不记进名单。
    #[serde(rename = "none")]
    NotRequired,
}

/// 文件里存的。
#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Stored {
    pairing: PairingMode,
    /// 以前的本机开关：以前的版本写下的文件里有（必填），这一版只在升级时读；写入时一律是 false（见模块说明）。不列出来的话
    /// `deny_unknown_fields` 会让那些文件读不出。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    enabled: Option<bool>,
}

/// 配对方式的存储。读写都经这里，内存里的一份与文件一致（写失败时不变）。
pub struct PairingStore {
    domain: Domain<Option<Stored>>,
    current: Mutex<PairingMode>,
}

impl PairingStore {
    /// 打开并读出；从没存过时是要配对（不写盘，用户改了才存）。
    pub fn open(storages: &Path) -> anyhow::Result<PairingStore> {
        let domain = Domain::<Option<Stored>>::open(storages, PAIRING_DOMAIN, None)?;
        let current = domain
            .global()?
            .map_or(PairingMode::Required, |stored| stored.pairing);
        Ok(PairingStore {
            domain,
            current: Mutex::new(current),
        })
    }

    pub fn get(&self) -> PairingMode {
        *self.current.lock().unwrap()
    }

    /// 改并落盘，返回改之前的；写失败时不变，错误交回调用方。以前的本机开关升级时已经读过，这里写成 false，只给降级用。
    pub fn set(&self, next: PairingMode) -> anyhow::Result<PairingMode> {
        let mut current = self.current.lock().unwrap();
        self.domain.set_global(&Some(Stored {
            pairing: next,
            enabled: Some(false),
        }))?;
        Ok(std::mem::replace(&mut current, next))
    }
}

/// 升级到常驻行之前，这台机器上远程控制开着没有（宿主清单里这一行据此定一次默认值，见 crates/host 的 `bundled_ts_plugins`）：
/// 存过本机开关的照它，从没存过的看已配对名单里有没有设备（再早的版本没有本机开关，远程控制有配对设备就在用）。读不出来时按
/// 没开：关着更稳妥，用户再开一次即可。`home` 是宿主数据目录。
pub fn in_use_before_upgrade(home: &Path) -> bool {
    let storages = ftai_storage::storages_dir(home);
    let Ok(domain) = Domain::<Option<Stored>>::open(&storages, PAIRING_DOMAIN, None) else {
        return false;
    };
    match domain.global() {
        Ok(Some(Stored {
            enabled: Some(enabled),
            ..
        })) => enabled,
        Ok(_) => crate::service::has_stored_devices(&storages).unwrap_or(false),
        Err(_) => false,
    }
}
