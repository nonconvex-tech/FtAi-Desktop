//! 宿主两头的身份核对（见 `apps/browser-extension/README.md` 的「身份、协议与进程」）。
//!
//! 核对规则本身是纯逻辑：规则不碰系统 API，「取签名」抽象成 [`SignatureQuery`]，
//! 真实实现走 macOS Security 框架（审计令牌 / 进程号），见 `crate::system_signature`，由实机验收覆盖。
//!
//! 两条核对：①拉起宿主的一方必须是正版 Google Chrome；②socket 另一端必须是正版 FtAi。
//! 开发档不做这两条核对；macOS 正式档没有配置团队 ID 时一律拒绝（fail-closed）。

// ②核对要带着「已经连上的那条连接」去取对端身份（macOS 走 Unix socket LOCAL_PEERTOKEN 与签名，
// Windows 走 Named Pipe GetNamedPipeServerProcessId + 同用户 SID + 安装位置）。
#![cfg(any(unix, windows))]

use serde::Deserialize;
#[cfg(unix)]
use std::os::unix::net::UnixStream;

/// 与 FtAi 主进程建立的本机连接类型：macOS 为 Unix domain socket，Windows 为重叠 Named Pipe。
#[cfg(unix)]
pub type PeerConnection = UnixStream;
#[cfg(windows)]
pub type PeerConnection = crate::pipe_win::PipeStream;

/// FtAi 的开发者团队 ID，由编译期 `FTAI_APPLE_TEAM_ID` / `APPLE_TEAM_ID` 注入（未配置时 fail-closed）。
/// Windows 按安装位置认 FtAi，没有对应的配置（见 [`SignatureQuery::peer_is_installed_ftai`]）。
#[cfg(unix)]
pub const FTAI_TEAM_ID: Option<&str> = match option_env!("FTAI_APPLE_TEAM_ID") {
    Some(id) if !id.is_empty() => Some(id),
    _ => match option_env!("APPLE_TEAM_ID") {
        Some(id) if !id.is_empty() => Some(id),
        _ => None,
    },
};

/// FtAi 桌面应用的应用标识，必须与 `electron-builder.yml` 的 `appId` 一致。
#[cfg(unix)]
pub const FTAI_BUNDLE_ID: &str = "tech.ft.ftai-desktop";

/// Google 的开发者团队 ID（macOS）或 Authenticode 签名主体（Windows）。
#[cfg(unix)]
pub const CHROME_TEAM_ID: &str = "EQHXZ8M8AV";
#[cfg(windows)]
pub const CHROME_TEAM_ID: &str = "Google LLC";

/// Windows 上 Google Chrome 正式签名的允许主体列表。
#[cfg(windows)]
pub const CHROME_TEAM_IDS: [&str; 2] = ["Google LLC", "Google Inc"];

/// 算正版 Chrome 的应用标识：macOS 为四档 Bundle ID，Windows 为 `chrome.exe`。
#[cfg(unix)]
pub const CHROME_BUNDLE_IDS: [&str; 4] = [
    "com.google.Chrome",
    "com.google.Chrome.beta",
    "com.google.Chrome.dev",
    "com.google.Chrome.canary",
];
#[cfg(windows)]
pub const CHROME_BUNDLE_IDS: [&str; 1] = ["chrome.exe"];

/// 仓库里的 `apps/browser-extension/channels.json`，编译时整个嵌进二进制。
///
/// 用 `include_str!` 而不是运行时按相对路径找文件：宿主会被复制到用户的 Application Support 再启动，
/// 那时机器上不一定有仓库（CI 与用户机器都没有）。代价是拿到商店分配的 ID 之后必须重新编译宿主，
/// 这一点写在 `apps/browser-extension/README.md`「上架与发布」里。
const CHANNELS_JSON: &str = include_str!("../../browser-extension/channels.json");

/// `channels.json` 里我们唯一要读的字段：某档的扩展 ID。
#[derive(Debug, Deserialize)]
struct ChannelsFile {
    dev: ChannelEntry,
    production: ChannelEntry,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ChannelEntry {
    extension_id: String,
}

/// 宿主运行档位。开发档两条核对都跳过，正式档两条都强制。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Channel {
    Dev,
    Production,
}

/// 编译时嵌入 `apps/browser-extension/channels.json` 得到的两档扩展 ID。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ExtensionIds {
    pub dev: String,
    pub production: String,
}

/// 两档扩展 ID：**只能**从编译时嵌进来的 `apps/browser-extension/channels.json` 取，不许手抄。
///
/// 解析失败时两档都返回空串，而空串与任何调用方参数都不相等（见 [`extension_id_of_caller`]），
/// 于是档位判断一律退回正式档、两条核对全开：文件坏掉的方向是「更严」而不是「放行」。
pub fn extension_ids() -> ExtensionIds {
    match serde_json::from_str::<ChannelsFile>(CHANNELS_JSON) {
        Ok(channels) => ExtensionIds {
            dev: channels.dev.extension_id,
            production: channels.production.extension_id,
        },
        Err(_) => ExtensionIds {
            dev: String::new(),
            production: String::new(),
        },
    }
}

/// 按 Chrome 传进来的调用方参数（`chrome-extension://<扩展 ID>/`）判断档位。
///
/// 开发档 ID → [`Channel::Dev`]（跳过核对）；正式档 ID → [`Channel::Production`]；
/// 两个都不是、格式不对、没有参数 → 一律按正式档强制核对：拿不准就按强的那档来。
///
/// 注意这里只判断「哪一档」：它由 Chrome 传进来的第一个参数决定，而 Chrome 传的就是调用方扩展
/// 自己的来源，扩展自己伪造不了别的扩展 ID。
pub fn channel_for_caller_extension_id(caller: Option<&str>) -> Channel {
    let ids = extension_ids();
    // 空 ID 永不匹配：它只可能来自「channels.json 解析失败」，那种情况必须走强核对。
    if !ids.dev.is_empty() && extension_id_of_caller(caller) == Some(ids.dev.as_str()) {
        return Channel::Dev;
    }
    Channel::Production
}

/// 从 `chrome-extension://<扩展 ID>/` 里取出扩展 ID；格式不合规（裸 ID、缺结尾斜杠、多了路径或查询串）
/// 一律返回 `None`，由调用方按「认不出」处理。
fn extension_id_of_caller(caller: Option<&str>) -> Option<&str> {
    let rest = caller?.strip_prefix("chrome-extension://")?;
    let id = rest.strip_suffix('/')?;
    if id.is_empty() || id.contains('/') {
        return None;
    }
    Some(id)
}

/// 代码签名查询结果。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Signature {
    /// 有签名：团队 ID + 应用标识。
    Signed { team_id: String, bundle_id: String },
    /// 对方没有代码签名。
    Unsigned,
    /// 取不到身份（查询失败、拿不到审计令牌且退不回进程号）。
    Unavailable,
}

/// 被核对的是哪一头。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Counterpart {
    /// ①拉起宿主的一方（Chrome）。
    Launcher,
    /// ②socket 另一端（FtAi）。
    Peer,
}

/// 「取某一头的签名」的可替换接口：单元测试用假结果，真实系统调用留给实机验收。
///
/// 两头分开成两个方法：①拉起方只需要进程自身能问到的信息；②socket 对方必须从
/// **已经连上的这条连接**上取身份（macOS 是审计令牌 `LOCAL_PEERTOKEN`，Windows 是管道服务端进程号），
/// 拿不到连接就没法核对。
pub trait SignatureQuery {
    fn launcher_signature(&self) -> Signature;
    #[cfg(unix)]
    fn peer_signature(&self, socket: &PeerConnection) -> Signature;
    /// Windows 安装包里的程序没有单独签名，因此不看签名，只认同一用户、同一安装目录里的 FtAi 主程序。
    #[cfg(windows)]
    fn peer_is_installed_ftai(&self, pipe: &PeerConnection) -> bool;
}

/// 核对没通过的原因；`reason()` 里的稳定标识会写到 stderr，便于实机定位是哪一条没通过。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum VerifyFailure {
    LauncherNotGoogleChrome,
    PeerNotFtAi,
}

impl VerifyFailure {
    /// stderr 里出现的稳定原因标识。
    pub fn reason(self) -> &'static str {
        match self {
            VerifyFailure::LauncherNotGoogleChrome => "launcher_not_google_chrome",
            VerifyFailure::PeerNotFtAi => "peer_not_ftai",
        }
    }
}

/// 这一档位下要不要核对某一头：开发档两条都跳过，正式档两条都强制。
///
/// 「跳过」只由「调用方是开发档的扩展 ID」触发，没有任何环境变量、命令行参数或配置能关掉核对；
/// 开发档本身也必须是我们自己构建的 `apps/browser-extension/dist/dev`，别人拿不到这个 ID。
pub fn verifies(counterpart: Counterpart, channel: Channel) -> bool {
    match (counterpart, channel) {
        (_, Channel::Dev) => false,
        (Counterpart::Launcher | Counterpart::Peer, Channel::Production) => true,
    }
}

/// 按头的种类核对身份要求；不通过时返回具体原因。
///
/// `socket` 是**已经连上的那一条连接**：②核对要从它取对端身份，因此必须由调用方把连接
/// 交进来，而不是让查询自己再连一次（再连一次拿到的就不是同一个对端了）。①核对发生在
/// 连 socket 之前，那时还没有连接，传 `None`。
#[cfg(unix)]
pub fn verify_counterpart(
    counterpart: Counterpart,
    socket: Option<&PeerConnection>,
    query: &dyn SignatureQuery,
) -> Result<(), VerifyFailure> {
    verify_counterpart_for_team(counterpart, socket, query, FTAI_TEAM_ID)
}

/// 同 macOS 的 `verify_counterpart`；②核对按安装位置认 FtAi，没有连接时同样拒绝。
#[cfg(windows)]
pub fn verify_counterpart(
    counterpart: Counterpart,
    socket: Option<&PeerConnection>,
    query: &dyn SignatureQuery,
) -> Result<(), VerifyFailure> {
    match counterpart {
        Counterpart::Launcher => verify_launcher(query),
        Counterpart::Peer => match socket {
            Some(pipe) if query.peer_is_installed_ftai(pipe) => Ok(()),
            _ => Err(VerifyFailure::PeerNotFtAi),
        },
    }
}

/// ①拉起宿主的一方必须是正版 Google Chrome。
fn verify_launcher(query: &dyn SignatureQuery) -> Result<(), VerifyFailure> {
    match query.launcher_signature() {
        Signature::Signed { team_id, bundle_id }
            if is_chrome_team(&team_id)
                && CHROME_BUNDLE_IDS
                    .iter()
                    .any(|expected| matches_bundle(&bundle_id, expected)) =>
        {
            Ok(())
        }
        _ => Err(VerifyFailure::LauncherNotGoogleChrome),
    }
}

fn is_chrome_team(team_id: &str) -> bool {
    #[cfg(unix)]
    {
        team_id == CHROME_TEAM_ID
    }
    #[cfg(windows)]
    {
        CHROME_TEAM_IDS.contains(&team_id)
    }
}

fn matches_bundle(actual: &str, expected: &str) -> bool {
    #[cfg(unix)]
    {
        actual == expected
    }
    #[cfg(windows)]
    {
        actual.eq_ignore_ascii_case(expected)
    }
}

/// 按指定的期望团队 ID 核对签名要求；`expected_team_id` 为 `None` 时对端核对一律拒绝（fail-closed）。
#[cfg(unix)]
pub fn verify_counterpart_for_team(
    counterpart: Counterpart,
    socket: Option<&PeerConnection>,
    query: &dyn SignatureQuery,
    expected_team_id: Option<&str>,
) -> Result<(), VerifyFailure> {
    match counterpart {
        Counterpart::Launcher => verify_launcher(query),
        // 没有连接就没有「另一端」可核对：这种调用是错的，按不通过处理（核对只在 fail closed 的方向留余地）。
        Counterpart::Peer => match socket {
            Some(socket) => match query.peer_signature(socket) {
                Signature::Signed { team_id, bundle_id }
                    if expected_team_id.is_some_and(|expected| team_id == expected)
                        && matches_bundle(&bundle_id, FTAI_BUNDLE_ID) =>
                {
                    Ok(())
                }
                _ => Err(VerifyFailure::PeerNotFtAi),
            },
            None => Err(VerifyFailure::PeerNotFtAi),
        },
    }
}
