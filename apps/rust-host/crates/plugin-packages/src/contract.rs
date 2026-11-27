//! 插件契约的核对（docs/rust-host/plugin-contract.md「版本与兼容」，契约版本就是插件 SDK 的版本）。
//! 与 0.12 的 `@ftai/plugin-contract` 同一套规则，只把「为 FtAi 开发的插件」的标记从 `dsh.bundle` 换成 SDK 2.0 的
//! `ftai.host`（后端入口）或 `ftai.client`（界面一半）：插件可以只有其中一半。
//!
//! 契约范围之外另核对界面一半引用的行（[`unavailable_rows`]）：同一个契约版本下，产品组合可以撤掉应用的某一行（0.14 删掉
//! `@ftai/client-vue`），引用它的界面一半在这个组合里跑不起来，要在执行它之前拒绝。

use serde_json::Value;

/// 本版本 Rust 宿主实现的插件契约版本，即 `@ftai/plugin-sdk` 的版本（tests/rules.rs 核对两处一致）。
pub const CONTRACT_VERSION: &str = "2.6.0";

/// 核对结论。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ContractCheck {
    /// 可以安装、加载。
    Ok,
    /// 不是为 FtAi 开发的插件：`ftai.host` 与 `ftai.client` 都没有，或 `ftai.contract` 不是 `^X.Y.Z`。
    Unsupported,
    /// 声明了契约范围，但本版本不满足（插件要求更新的桌面端，或桌面端已升到新的 major）。
    Incompatible,
}

pub(crate) type Version = (u64, u64, u64);

pub(crate) fn parse(text: &str, caret: bool) -> Option<Version> {
    let text = if caret { text.strip_prefix('^')? } else { text };
    let mut parts = text.split('.');
    let mut next = || -> Option<u64> {
        let part = parts.next()?;
        // 只认十进制数字（同 0.12 的 `^\d+` 写法）：拒绝预发布、构建号与前导的 +、空格
        (!part.is_empty() && part.bytes().all(|byte| byte.is_ascii_digit()))
            .then(|| part.parse().ok())
            .flatten()
    };
    let version = (next()?, next()?, next()?);
    parts.next().is_none().then_some(version)
}

/// semver 的 `^`：不低于要求的版本，且不越过它最左边的非零位。
fn satisfies_caret(version: Version, required: Version) -> bool {
    if version < required {
        return false;
    }
    if required.0 > 0 {
        return version.0 == required.0;
    }
    if required.1 > 0 {
        return version.0 == 0 && version.1 == required.1;
    }
    version.0 == 0 && version.1 == 0 && version.2 == required.2
}

/// 契约范围（只认 `^X.Y.Z`）是否被本版本实现的契约版本 `implemented` 满足；写法不对时为 false。插件市场按服务端记下的范围
/// 判断一个版本能不能装，与安装门禁同一套规则。
pub fn contract_satisfied(range: &str, implemented: &str) -> bool {
    match (parse(range, true), parse(implemented, false)) {
        (Some(required), Some(version)) => satisfies_caret(version, required),
        _ => false,
    }
}

/// 核对插件的 package.json。`implemented` 是桌面端实现的契约版本 `X.Y.Z`，写错时报错而不是放行。
pub fn check_contract(manifest: &Value, implemented: &str) -> anyhow::Result<ContractCheck> {
    let version = parse(implemented, false)
        .ok_or_else(|| anyhow::anyhow!("invalid contract version: {implemented}"))?;
    let declared = |pointer: &str| {
        manifest
            .pointer(pointer)
            .and_then(Value::as_str)
            .is_some_and(|path| !path.is_empty())
    };
    let half = declared("/ftai/host") || declared("/ftai/client/entry");
    let required = manifest
        .pointer("/ftai/contract")
        .and_then(Value::as_str)
        .and_then(|range| parse(range, true));
    Ok(match (half, required) {
        (true, Some(required)) => {
            if satisfies_caret(version, required) {
                ContractCheck::Ok
            } else {
                ContractCheck::Incompatible
            }
        }
        _ => ContractCheck::Unsupported,
    })
}

/// 界面一半引用、本产品组合不提供的行：`ftai.client.external` 里不在 `app_rows`（组合里应用自己的行）中的，按插件写的顺序。
/// 只认组合给的行，不按包名猜运行时：没写某一行不说明什么，写了组合不提供的行就跑不起来。没有界面一半、或界面一半
/// 不引用任何行的插件为空；`external` 写错（不是字符串的列表）由加载时读界面一半报出（`client_half`），这里不管。
pub fn unavailable_rows(manifest: &Value, app_rows: &[String]) -> Vec<String> {
    manifest
        .pointer("/ftai/client/external")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .filter(|row| !app_rows.iter().any(|provided| provided == row))
        .map(str::to_owned)
        .collect()
}
