//! 能力包预装与自动更新计划（纯计算，不执行 IO）：
//!
//! - 仅遍历管理端标了 `preinstalled: true` 的市场条目；
//! - **硬约束**：预装与自动更新的目标版本必须是 `npm` 来源且未声明 `stdio` MCP（`!has_stdio_mcp`），
//!   不满足时纳入 `skipped`，绝不在后台发起 `git`/`url` 下载或拉起本地 `stdio` 命令；
//! - 本机已存在 `<name>@market`：未记录过则 `mark`，若 `status == UpdateAvailable` 且满足硬约束则 `update`；
//! - 本机无 `<name>@market` 但存在同名 `@builtin` 或 `@manual-*`：仅 `mark`，绝不覆盖也不自动更新；
//! - 本机无同名包：未记录过且 `status == NotInstalled` 且满足硬约束则 `install`；已记录过（用户卸载过）不再装回。

use crate::market::{PackMarket, PackMarketEntry, PackMarketSource, PackMarketStatus};
use crate::store::{InstalledPack, MARKET_NAMESPACE};

/// 一次预装与自动更新检查要执行的清单，均为能力包 `name`。
#[derive(Debug, Default, PartialEq, Eq)]
pub struct Plan {
    /// 需要静默预装的能力包。
    pub install: Vec<String>,
    /// 需要静默自动更新的能力包（均为已安装的 `<name>@market`）。
    pub update: Vec<String>,
    /// 本机已存在、需补记到 `packs.json` 的 `preinstalled` 的能力包。
    pub mark: Vec<String>,
    /// 标了预装但目标版本不满足硬约束（非 `npm` 或含 `stdio` MCP）而被跳过的能力包。
    pub skipped: Vec<String>,
}

/// 目标版本是否满足预装硬约束：必须存在目标版本、来源为 `npm` 且未声明 `stdio` MCP。
fn target_eligible(entry: &PackMarketEntry) -> bool {
    let Some(target) = entry.target_version.as_deref().and_then(|target| {
        entry
            .versions
            .iter()
            .find(|version| version.version == target)
    }) else {
        return false;
    };
    matches!(target.source, PackMarketSource::Npm { .. }) && !target.capabilities.has_stdio_mcp
}

/// 根据已结合本机状态的市场目录、本机已装能力包与 `packs.json` 中的 `preinstalled` 记录算出本次计划。
pub fn plan(market: &PackMarket, installed: &[InstalledPack], preinstalled: &[String]) -> Plan {
    let mut plan = Plan::default();
    for entry in market.packs.iter().filter(|entry| entry.preinstalled) {
        let name = entry.name.clone();
        let seen = preinstalled.iter().any(|item| item == &name);
        let has_market = installed
            .iter()
            .any(|pack| pack.name == name && pack.namespace == MARKET_NAMESPACE);
        let has_other = installed
            .iter()
            .any(|pack| pack.name == name && pack.namespace != MARKET_NAMESPACE);

        if has_market {
            if !seen {
                plan.mark.push(name.clone());
            }
            if entry.status == PackMarketStatus::UpdateAvailable {
                if target_eligible(entry) {
                    plan.update.push(name);
                } else {
                    plan.skipped.push(name);
                }
            }
            continue;
        }

        // 本机存在同名手动包（`@manual-*`）或内置包（`@builtin`）：只补记已预装，绝不覆盖也不自动更新
        if has_other {
            if !seen {
                plan.mark.push(name);
            }
            continue;
        }

        // 本机无同名包：仅在从未预装过且存在可装版本时安装；卸载过的（seen == true）不再装回
        if !seen && entry.status == PackMarketStatus::NotInstalled {
            if target_eligible(entry) {
                plan.install.push(name);
            } else {
                plan.skipped.push(name);
            }
        }
    }
    plan
}
