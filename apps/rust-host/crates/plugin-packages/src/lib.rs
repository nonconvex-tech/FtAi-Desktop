//! TS 插件的安装门禁（docs/architecture.md「安装与门禁」），规则沿用 0.12 的 `@ftai/plugin-package-policy`，
//! 改由 Rust 宿主执行：
//!
//! 1. **来源**：每个包都来自策略里的 npm 源、带完整性哈希；git、目录、`link:`、别名与外部 tarball 一律拒绝。例外是开了
//!    本地包文件的插件目录（profile，[`Installer::allow_local_tarballs`]）：直接安装的插件可以是它 `tarballs/` 里的包文件；
//! 2. **白名单**（策略开启时）：「包名@版本」在白名单里，且完整性哈希一致——审核的是具体的包文件，不是名字；
//! 3. **契约**：直接安装的包必须是为 FtAi 开发的插件（package.json 有 `ftai.host` 或 `ftai.client`，以及 `^X.Y.Z` 形式的
//!    `ftai.contract`），且本版本实现的契约版本满足这个范围；有界面一半的，`ftai.client.external` 引用的行都由本产品
//!    组合提供（宿主组合清单里应用自己的那一组行）；契约下限不低于 2.3.0 的，`ftai.capabilities` 写法要对
//!    （[`declared_capabilities`]）。它是兼容性门禁，不是安全边界。
//!
//! 安装时宿主先让 pnpm 只解析、不落盘，按解析出的 lockfile 核对，全部通过才按这份 lockfile 安装；已装的插件在宿主启动时
//! 按插件目录里的 lockfile 与已装的 package.json 再核对一遍，核对不过的不加载。任何一项读不到、解析不了都按拒绝。
//! 插件目录的布局与安装步骤见 [`installer`]。

mod capabilities;
mod contract;
mod gate;
pub mod installer;
mod lockfile;

pub use capabilities::declared_capabilities;
pub use contract::{
    CONTRACT_VERSION, ContractCheck, check_contract, contract_satisfied, unavailable_rows,
};
pub use gate::{Allowed, ManifestSource, Policy, Rechecked, Rejection, Verified, recheck, verify};
pub use installer::{
    BatchInstallOutcome, ClientHalf, HostRow, InspectError, InstallError, Installer, PnpmExit,
    PublishedPackage, RunPnpm, VerifiedInstallItem, client_half, host_entry, host_rows,
    tarball_manifest,
};
pub use lockfile::{Direct, Lockfile, Resolution};
