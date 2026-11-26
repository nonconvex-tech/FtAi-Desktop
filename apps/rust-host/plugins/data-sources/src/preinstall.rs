//! 预装与自动更新（docs/features/data-source-market.md 的「预装与自动更新」）：按市场目录、本机装着的源与预装过的记录，
//! 算出这一次检查要做的事。这里只算不做，宿主的检查（lib.rs 的 `maintain`）照着装、记。
//!
//! - 只看管理端标了预装的源；目录里的状态已按本机算好（market.rs），外部用户看不到的内部源不在其中。
//! - 预装：没装、也没预装过的装上；已经装着的记为预装过。预装过的源被卸载后不再装回。
//! - 自动更新：状态是「可更新」的装目标版本（目标版本总比装着的新，所以不会降级）。新版本要用的服务地址与装着的不同、
//!   又不在授权名单里时不更新：静默装上会让一个能用的源变成「服务地址未授权」，留给用户在设置页更新并确认。

use crate::market::{DataSourceMarket, DataSourceMarketEntry, DataSourceMarketStatus};
use crate::packages::{DataSourceAuthDeclaration, DataSourceSummary};

/// 一次检查要做的事，都是源 id。
#[derive(Debug, Default, PartialEq, Eq)]
pub struct Plan {
    /// 要预装的源。
    pub install: Vec<String>,
    /// 要自动更新的源。
    pub update: Vec<String>,
    /// 已经装着、要记为预装过的源。
    pub mark: Vec<String>,
    /// 有更新但新版本要用没授权的服务地址、停在「可更新」的源。
    pub held: Vec<String>,
}

/// `authorized` 判断一个服务地址（origin）在不在授权名单里。
pub fn plan(
    market: &DataSourceMarket,
    installed: &[DataSourceSummary],
    preinstalled: &[String],
    authorized: &dyn Fn(&str) -> bool,
) -> Plan {
    let mut plan = Plan::default();
    for entry in market.sources.iter().filter(|entry| entry.preinstalled) {
        let id = entry.id.clone();
        let seen = preinstalled.contains(&id);
        match entry.status {
            DataSourceMarketStatus::NotInstalled if !seen => plan.install.push(id),
            DataSourceMarketStatus::Installed if !seen => plan.mark.push(id),
            DataSourceMarketStatus::UpdateAvailable => {
                if !seen {
                    plan.mark.push(id.clone());
                }
                if needs_new_authorization(entry, installed, authorized) {
                    plan.held.push(id);
                } else {
                    plan.update.push(id);
                }
            }
            _ => {}
        }
    }
    plan
}

/// 目标版本要用的服务地址与装着的不同，且不在授权名单里。
fn needs_new_authorization(
    entry: &DataSourceMarketEntry,
    installed: &[DataSourceSummary],
    authorized: &dyn Fn(&str) -> bool,
) -> bool {
    let Some(target) = entry.target_version.as_deref().and_then(|target| {
        entry
            .versions
            .iter()
            .find(|version| version.version == target)
    }) else {
        return false;
    };
    let Some(origin) = target.sso_origin.as_deref() else {
        return false;
    };
    let current = installed
        .iter()
        .find(|summary| summary.id == entry.id)
        .and_then(|summary| match &summary.auth {
            DataSourceAuthDeclaration::EnterpriseSso { origin } => origin.as_deref(),
            _ => None,
        });
    current != Some(origin) && !authorized(origin)
}
