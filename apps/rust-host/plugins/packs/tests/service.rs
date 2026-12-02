//! 服务层：状态文件读不了时不启用也不写、官方市场取不到配置、手动更新不能指向市场的命名空间。

mod support;

use ftai_plugin_packs::types::{ConflictAction, PackInstallOptions, PackInstallSource};
use support::{Options, harness, temp, text, write_pack};

fn local(path: &std::path::Path) -> PackInstallSource {
    PackInstallSource::Local { path: text(path) }
}

fn code<T: std::fmt::Debug>(result: Result<T, ftai_remote::RemoteError>) -> String {
    result.unwrap_err().code
}

#[tokio::test]
async fn an_unreadable_state_file_enables_nothing_and_refuses_writes() {
    let h = harness(Options {
        packs_json: Some("{ broken".into()),
        builtin: true,
        ..Options::default()
    })
    .await;
    assert_eq!(code(h.packs.list().await), "ftai-packs/state-unreadable");
    assert!(h.skill_names().await.is_empty());
    assert!(!h.packs.is_enabled("documents@builtin"));
    assert_eq!(
        code(h.packs.set_enabled("stock-card@builtin", true).await),
        "ftai-packs/state-unreadable"
    );
    assert_eq!(std::fs::read_to_string(&h.packs_path).unwrap(), "{ broken");
}

#[tokio::test]
async fn the_market_is_unavailable_without_the_account_plugin() {
    let h = harness(Options::default()).await;
    assert_eq!(
        code(h.packs.market(false).await),
        "ftai-packs/market-unavailable"
    );
}

#[tokio::test]
async fn manual_update_target_cannot_point_to_market_namespace() {
    let h = harness(Options::default()).await;
    let (_src_dir, src) = temp();
    let result = h
        .packs
        .add(
            local(&write_pack(&src, "demo", "1.0.0", None)),
            PackInstallOptions {
                conflict_action: Some(ConflictAction::UpdateExisting),
                target: Some("demo@market".into()),
            },
        )
        .await;
    assert_eq!(code(result), "ftai-packs/market-reserved");
}
