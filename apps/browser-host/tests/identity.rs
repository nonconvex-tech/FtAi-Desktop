//! 宿主身份核对：只锁规则（团队 ID + 应用标识、档位判断、两条核对的适用性）。
//!
//! 真实的系统调用（审计令牌、LOCAL_PEERTOKEN、签名要求）在单元测试里测不了，
//! 这里用可替换的 SignatureQuery 喂假结果；真实链路留给实机验收。

// 身份核对本身与 unix socket 绑定（②核对要带着已经连上的那条连接，见 identity.rs）。
#![cfg(unix)]

mod common;

use common::{FakeQuery, caller_argument, extension_id_of, signed};
use ftai_browser_host::identity::{self, Channel, Counterpart, Signature, VerifyFailure};
use std::os::unix::net::UnixStream;

/// 宿主的源码（src/ 下全部 .rs）。
fn host_sources() -> String {
    let mut files: Vec<_> = std::fs::read_dir(concat!(env!("CARGO_MANIFEST_DIR"), "/src"))
        .expect("读得到宿主源码目录")
        .filter_map(|entry| entry.ok())
        .map(|entry| entry.path())
        .filter(|path| {
            path.extension()
                .map(|extension| extension == "rs")
                .unwrap_or(false)
        })
        .collect();
    files.sort();
    files
        .iter()
        .map(|path| std::fs::read_to_string(path).unwrap_or_default())
        .collect::<Vec<_>>()
        .join("\n")
}

#[test]
fn the_two_ids_are_embedded_from_the_repository_channels_file() {
    let sources = host_sources();
    // 编译时嵌进来，而不是运行期按源码目录找文件：安装包里没有仓库，CI 也是从源码重编。
    assert!(
        sources.contains("include_str!") || sources.contains("include_bytes!"),
        "宿主必须用 include_str!/include_bytes! 把 apps/browser-extension/channels.json 嵌进来"
    );
    assert!(
        sources.contains("apps/browser-extension/channels.json"),
        "嵌入的必须是仓库里的 apps/browser-extension/channels.json"
    );
    // 手抄的迹象：源码里直接写出两档 ID 的字面量
    for channel in ["dev", "production"] {
        assert!(
            !sources.contains(&extension_id_of(channel)),
            "{channel} 档的扩展 ID 不许手抄进宿主源码"
        );
    }
}

const TEST_TEAM_ID: &str = "TESTTEAM01";

fn valid() -> FakeQuery {
    FakeQuery {
        launcher: signed(identity::CHROME_TEAM_ID, "com.google.Chrome"),
        peer: signed(TEST_TEAM_ID, identity::FTAI_BUNDLE_ID),
    }
}

/// ②核对必须带着「已经连上的这条连接」：规则本身不看它，真实实现要从它取审计令牌。
/// 返回两条连接，测试里另一个端点要留活，别让对端提前关掉。
fn peer_socket() -> (UnixStream, UnixStream) {
    UnixStream::pair().expect("内存里的 socket 对")
}

fn parse_channel_error(result: Result<(), VerifyFailure>) -> VerifyFailure {
    match result {
        Ok(()) => panic!("应当被拒绝，却通过了核对"),
        Err(failure) => failure,
    }
}

// ---------------------------------------------------------------- 档位判断

#[test]
fn channel_follows_the_two_extension_ids_embedded_at_build_time() {
    let dev = extension_id_of("dev");
    let production = extension_id_of("production");
    assert_ne!(dev, production, "两档 ID 必须不同，否则档位判断无从谈起");
    assert_eq!(
        identity::channel_for_caller_extension_id(Some(&caller_argument(&dev))),
        Channel::Dev
    );
    assert_eq!(
        identity::channel_for_caller_extension_id(Some(&caller_argument(&production))),
        Channel::Production
    );
}

#[test]
fn unknown_malformed_or_missing_caller_falls_back_to_production() {
    // 拿不准的调用方一律按正式档强制核对：这是唯一的兜底，不能有「认不出就放过」的分支。
    let dev = extension_id_of("dev");
    let callers = [
        None,
        // 空串、别的扩展 ID、别的协议、带查询串
        Some(String::new()),
        Some("chrome-extension://someotherextensionid00000000/".to_string()),
        Some("https://example.com/".to_string()),
        Some(format!("chrome-extension://{dev}/?ref=dev")),
        // 格式不对：只有裸 ID、少了结尾斜杠、多了路径
        Some(dev.clone()),
        Some(format!("chrome-extension://{dev}")),
        Some(format!("chrome-extension://{dev}/pages")),
    ];
    for caller in callers {
        assert_eq!(
            identity::channel_for_caller_extension_id(caller.as_deref()),
            Channel::Production,
            "调用方参数 {caller:?} 必须按正式档强制核对"
        );
    }
}

#[test]
fn dev_channel_skips_both_checks_and_production_enforces_both() {
    for counterpart in [Counterpart::Launcher, Counterpart::Peer] {
        assert!(!identity::verifies(counterpart, Channel::Dev));
        assert!(identity::verifies(counterpart, Channel::Production));
    }
}

// ---------------------------------------------------------------- ①拉起方

#[test]
fn launcher_accepts_google_team_and_all_four_chrome_flavors() {
    for bundle_id in identity::CHROME_BUNDLE_IDS {
        let query = FakeQuery {
            launcher: signed(identity::CHROME_TEAM_ID, bundle_id),
            peer: signed(TEST_TEAM_ID, identity::FTAI_BUNDLE_ID),
        };
        assert_eq!(
            identity::verify_counterpart_for_team(
                Counterpart::Launcher,
                None,
                &query,
                Some(TEST_TEAM_ID),
            ),
            Ok(()),
            "{bundle_id} 是正版 Chrome，应当通过"
        );
    }
}

#[test]
fn launcher_rejects_everything_but_google_chrome() {
    let cases = [
        // 别的团队 ID
        signed("ABCDE12345", "com.google.Chrome"),
        // 同团队但别的标识（Google 的其他应用、Chrome 的 Helper）
        signed(identity::CHROME_TEAM_ID, "com.google.Chrome.helper"),
        signed(identity::CHROME_TEAM_ID, "com.google.other"),
        // Chromium 不是 Google Chrome
        signed(identity::CHROME_TEAM_ID, "org.chromium.Chromium"),
        signed("ABCDE12345", "org.chromium.Chromium"),
        // 没有签名 / 取不到身份
        Signature::Unsigned,
        Signature::Unavailable,
    ];
    for launcher in cases {
        let query = FakeQuery {
            launcher: launcher.clone(),
            peer: signed(TEST_TEAM_ID, identity::FTAI_BUNDLE_ID),
        };
        let failure = parse_channel_error(identity::verify_counterpart_for_team(
            Counterpart::Launcher,
            None,
            &query,
            Some(TEST_TEAM_ID),
        ));
        assert_eq!(
            failure,
            VerifyFailure::LauncherNotGoogleChrome,
            "{launcher:?} 不是正版 Chrome，必须被拒绝"
        );
        // stderr 用这个标识说明是哪一条没通过，不能改
        assert_eq!(failure.reason(), "launcher_not_google_chrome");
    }
}

// ---------------------------------------------------------------- ②socket 对方

#[test]
fn peer_accepts_only_signed_ftai() {
    let query = valid();
    let (socket, _keep_alive) = peer_socket();
    assert_eq!(
        identity::verify_counterpart_for_team(
            Counterpart::Peer,
            Some(&socket),
            &query,
            Some(TEST_TEAM_ID),
        ),
        Ok(())
    );
}

#[test]
fn peer_fails_closed_when_team_id_is_unconfigured() {
    let query = valid();
    let (socket, _keep_alive) = peer_socket();
    let failure = parse_channel_error(identity::verify_counterpart_for_team(
        Counterpart::Peer,
        Some(&socket),
        &query,
        None,
    ));
    assert_eq!(failure, VerifyFailure::PeerNotFtAi);
}

#[test]
fn peer_rejects_other_team_other_bundle_unsigned_or_unavailable() {
    let cases = [
        signed("ABCDE12345", identity::FTAI_BUNDLE_ID),
        signed(TEST_TEAM_ID, "tech.ft.ftai-desktop.helper"),
        signed(TEST_TEAM_ID, "com.other.app"),
        signed("ABCDE12345", "com.other.app"),
        Signature::Unsigned,
        Signature::Unavailable,
    ];
    let (socket, _keep_alive) = peer_socket();
    for peer in cases {
        let query = FakeQuery {
            launcher: signed(identity::CHROME_TEAM_ID, "com.google.Chrome"),
            peer: peer.clone(),
        };
        let failure = parse_channel_error(identity::verify_counterpart_for_team(
            Counterpart::Peer,
            Some(&socket),
            &query,
            Some(TEST_TEAM_ID),
        ));
        assert_eq!(
            failure,
            VerifyFailure::PeerNotFtAi,
            "{peer:?} 不是正版 FtAi，必须被拒绝"
        );
        assert_eq!(failure.reason(), "peer_not_ftai");
    }
}

// ---------------------------------------------------------------- 契约

#[test]
fn ftai_bundle_id_matches_electron_builder_app_id() {
    let yml = std::fs::read_to_string(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../electron-builder.yml"
    ))
    .expect("读得到仓库根目录的 electron-builder.yml");
    let app_id = yml
        .lines()
        .find_map(|line| line.trim().strip_prefix("appId:"))
        .map(|value| value.trim().trim_matches('"').to_string())
        .expect("electron-builder.yml 必须有 appId");
    assert_eq!(app_id, identity::FTAI_BUNDLE_ID);
    // 这条常量必须在核对规则里真的生效：按 yml 里的 appId 签名的一端应当被接受。
    let query = FakeQuery {
        launcher: signed(identity::CHROME_TEAM_ID, "com.google.Chrome"),
        peer: signed(TEST_TEAM_ID, &app_id),
    };
    let (socket, _keep_alive) = peer_socket();
    assert_eq!(
        identity::verify_counterpart_for_team(
            Counterpart::Peer,
            Some(&socket),
            &query,
            Some(TEST_TEAM_ID),
        ),
        Ok(())
    );
}
