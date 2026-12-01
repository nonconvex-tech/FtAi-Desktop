//! 配对名单的持久化边界，照 0.12 的 pairing.test.ts：批准必须能从重载后的名单恢复信任，账号之间互不继承；
//! 写失败不能留下内存里的假信任或假撤销，同设备换 key 也不能提前通知断流。另测请求的过期、最近连接时间的写回精度，
//! 以及离线时移除留下的一次性记录。

mod common;

use std::sync::{Arc, Mutex};

use common::{Host, candidate};
use ftai_plugin_remote_control::pairing::{
    MAX_REVOCATIONS_PER_USER, MISMATCH_WINDOW_MS, PAIRING_TTL, PairingAnswer, PairingOutcome,
    PairingRegistry, StoredDevice, StoredRevocation,
};
use tokio_util::sync::CancellationToken;

fn old_device() -> StoredDevice {
    StoredDevice {
        user_id: "u1".into(),
        device_id: "phone-1".into(),
        device_name: "Old Phone".into(),
        public_key: "old-key".into(),
        paired_at: 1,
        last_seen_at: 1,
    }
}

fn first_request(registry: &PairingRegistry) -> String {
    registry.pending_requests()[0].request_id.clone()
}

#[tokio::test]
async fn approved_trust_reloads_and_the_same_device_id_is_isolated_by_account() {
    let host = Host::new("u1", Vec::new());
    let registry = PairingRegistry::new(host.clone(), Vec::new(), Vec::new());
    let first = registry.request(candidate("u1-key", "phone-1"), CancellationToken::new());
    assert_eq!(
        registry
            .respond(&first_request(&registry), Some("123456"), |_| {})
            .unwrap(),
        PairingAnswer::Approved
    );
    assert_eq!(first.await, PairingOutcome::Approved);
    assert_eq!(host.persisted().len(), 1);

    // 模拟插件重启：只带落盘数据，不带上一个名单的内存
    let replaced = Mutex::new(Vec::<String>::new());
    let reloaded = PairingRegistry::new(host.clone(), host.persisted(), Vec::new());
    assert!(reloaded.is_trusted("u1-key"));
    host.switch_to("u2");
    assert!(!reloaded.is_trusted("u1-key"));
    assert!(reloaded.trusted_devices().is_empty());

    let second = reloaded.request(candidate("u2-key", "phone-1"), CancellationToken::new());
    reloaded
        .respond(&first_request(&reloaded), Some("123456"), |key| {
            replaced.lock().unwrap().push(key.into())
        })
        .unwrap();
    assert_eq!(second.await, PairingOutcome::Approved);
    let owners: Vec<(String, String)> = host
        .persisted()
        .into_iter()
        .map(|device| (device.user_id, device.public_key))
        .collect();
    assert_eq!(
        owners,
        [
            ("u1".to_owned(), "u1-key".to_owned()),
            ("u2".to_owned(), "u2-key".to_owned())
        ]
    );
    assert!(replaced.lock().unwrap().is_empty());
    assert!(reloaded.is_trusted("u2-key"));
    assert!(!reloaded.is_trusted("u1-key"));
    host.switch_to("u1");
    assert!(reloaded.is_trusted("u1-key"));
    assert!(!reloaded.is_trusted("u2-key"));
}

#[tokio::test]
async fn a_key_replacement_that_fails_to_save_keeps_the_old_trust_and_disconnects_nothing() {
    let host = Host::new("u1", vec![old_device()]);
    host.fail_with(Some("disk full"));
    let registry = PairingRegistry::new(host.clone(), vec![old_device()], Vec::new());
    let replaced = Mutex::new(Vec::<String>::new());

    let outcome = registry.request(candidate("new-key", "phone-1"), CancellationToken::new());
    let error = registry
        .respond(&first_request(&registry), Some("123456"), |key| {
            replaced.lock().unwrap().push(key.into())
        })
        .unwrap_err();
    assert!(error.to_string().contains("disk full"), "{error}");
    assert_eq!(outcome.await, PairingOutcome::Cancelled);
    assert!(registry.pending_requests().is_empty());
    assert!(registry.is_trusted("old-key"));
    assert!(!registry.is_trusted("new-key"));
    assert!(replaced.lock().unwrap().is_empty());

    // 盘上仍是旧名单，重启不能恢复出刚才看似批准的新 key
    let reloaded = PairingRegistry::new(Host::new("u1", Vec::new()), host.persisted(), Vec::new());
    assert!(reloaded.is_trusted("old-key"));
    assert!(!reloaded.is_trusted("new-key"));
}

#[tokio::test]
async fn an_approval_saving_while_the_account_changes_stays_on_its_account_and_disconnects_nothing()
{
    let host = Host::new("u1", vec![old_device()]);
    let switching = Arc::downgrade(&host);
    host.during_save(move || switching.upgrade().unwrap().switch_to("u2"));
    let registry = PairingRegistry::new(host.clone(), vec![old_device()], Vec::new());
    let replaced = Mutex::new(Vec::<String>::new());

    let outcome = registry.request(candidate("new-key", "phone-1"), CancellationToken::new());
    registry
        .respond(&first_request(&registry), Some("123456"), |key| {
            replaced.lock().unwrap().push(key.into())
        })
        .unwrap();
    assert_eq!(outcome.await, PairingOutcome::Approved);
    let persisted = host.persisted();
    assert_eq!(persisted.len(), 1);
    assert_eq!(
        (
            persisted[0].user_id.as_str(),
            persisted[0].public_key.as_str()
        ),
        ("u1", "new-key")
    );
    assert!(replaced.lock().unwrap().is_empty());
    assert!(!registry.is_trusted("new-key"));
    host.switch_to("u1");
    assert!(registry.is_trusted("new-key"));
    assert!(!registry.is_trusted("old-key"));
}

#[tokio::test]
async fn a_revoke_that_fails_to_save_is_neither_reported_nor_reloaded_and_can_be_retried() {
    let host = Host::new("u1", vec![old_device()]);
    host.fail_with(Some("read-only storage"));
    let registry = PairingRegistry::new(host.clone(), vec![old_device()], Vec::new());

    let error = registry.revoke("phone-1", |_| false).unwrap_err();
    assert!(error.to_string().contains("read-only storage"), "{error}");
    assert!(registry.is_trusted("old-key"));
    assert_eq!(registry.trusted_devices().len(), 1);
    assert_eq!(host.persisted(), [old_device()]);
    let after_failure =
        PairingRegistry::new(Host::new("u1", Vec::new()), host.persisted(), Vec::new());
    assert!(after_failure.is_trusted("old-key"));

    host.fail_with(None);
    assert_eq!(
        registry.revoke("phone-1", |_| false).unwrap().as_deref(),
        Some("old-key")
    );
    assert!(!registry.is_trusted("old-key"));
    assert!(host.persisted().is_empty());
    let after_success =
        PairingRegistry::new(Host::new("u1", Vec::new()), host.persisted(), Vec::new());
    assert!(!after_success.is_trusted("old-key"));
}

#[tokio::test(start_paused = true)]
async fn an_unanswered_request_expires_after_its_lifetime() {
    let host = Host::new("u1", Vec::new());
    let registry = PairingRegistry::new(host, Vec::new(), Vec::new());
    let outcome =
        tokio::spawn(registry.request(candidate("k", "phone-1"), CancellationToken::new()));
    tokio::time::sleep(PAIRING_TTL - std::time::Duration::from_secs(1)).await;
    assert_eq!(registry.pending_requests().len(), 1);
    assert_eq!(outcome.await.unwrap(), PairingOutcome::Expired);
    assert!(registry.pending_requests().is_empty());
}

#[tokio::test]
async fn a_removal_record_survives_a_reload_and_is_taken_once_by_its_own_account() {
    let host = Host::new("u1", vec![old_device()]);
    let registry = PairingRegistry::new(host.clone(), vec![old_device()], Vec::new());
    assert_eq!(
        registry.revoke("phone-1", |_| true).unwrap().as_deref(),
        Some("old-key")
    );
    let record = StoredRevocation {
        user_id: "u1".into(),
        public_key: "old-key".into(),
        revoked_at: 1_000_000,
    };
    assert_eq!(host.revocations(), [record]);

    let reloaded = PairingRegistry::new(host.clone(), host.persisted(), host.revocations());
    host.switch_to("u2");
    assert!(!reloaded.take_revocation("old-key"));
    host.switch_to("u1");
    assert!(reloaded.take_revocation("old-key"));
    assert!(!reloaded.take_revocation("old-key"));
    reloaded.save_revocations();
    assert!(host.revocations().is_empty());
}

#[tokio::test]
async fn only_the_latest_removal_records_of_an_account_are_kept() {
    let devices: Vec<StoredDevice> = (0..=MAX_REVOCATIONS_PER_USER)
        .map(|index| StoredDevice {
            device_id: format!("phone-{index}"),
            public_key: format!("key-{index}"),
            ..old_device()
        })
        .collect();
    let other = StoredRevocation {
        user_id: "u2".into(),
        public_key: "key-u2".into(),
        revoked_at: 1,
    };
    let host = Host::new("u1", devices.clone());
    let registry = PairingRegistry::new(host.clone(), devices, vec![other.clone()]);
    for index in 0..=MAX_REVOCATIONS_PER_USER {
        registry
            .revoke(&format!("phone-{index}"), |_| true)
            .unwrap();
    }
    let kept: Vec<String> = host
        .revocations()
        .into_iter()
        .map(|record| record.public_key)
        .collect();
    let mut expected = vec![other.public_key];
    expected.extend((1..=MAX_REVOCATIONS_PER_USER).map(|index| format!("key-{index}")));
    assert_eq!(kept, expected);
}

#[tokio::test]
async fn only_the_handshake_code_approves_and_spaces_in_the_input_are_ignored() {
    let host = Host::new("u1", Vec::new());
    let registry = PairingRegistry::new(host.clone(), Vec::new(), Vec::new());
    let outcome = registry.request(candidate("k1", "phone-1"), CancellationToken::new());
    // 验证码不推给界面
    let view = serde_json::to_string(&registry.pending_requests()[0]).unwrap();
    assert!(!view.contains("123456"), "{view}");
    assert_eq!(
        registry
            .respond(&first_request(&registry), Some("123 456"), |_| {})
            .unwrap(),
        PairingAnswer::Approved
    );
    assert_eq!(outcome.await, PairingOutcome::Approved);
    assert!(registry.is_trusted("k1"));
}

#[tokio::test]
async fn the_first_wrong_code_ends_the_request_without_trusting_the_device() {
    let host = Host::new("u1", Vec::new());
    let registry = PairingRegistry::new(host.clone(), Vec::new(), Vec::new());
    let outcome = registry.request(candidate("k1", "phone-1"), CancellationToken::new());
    let request_id = first_request(&registry);
    assert_eq!(
        registry
            .respond(&request_id, Some("654321"), |_| {})
            .unwrap(),
        PairingAnswer::Mismatch
    );
    assert_eq!(outcome.await, PairingOutcome::Mismatch);
    assert!(registry.pending_requests().is_empty());
    // 输错后请求已结束，再输对也不能放行
    assert_eq!(
        registry
            .respond(&request_id, Some("123456"), |_| {})
            .unwrap(),
        PairingAnswer::Gone
    );
    assert!(!registry.is_trusted("k1"));
}

#[tokio::test]
async fn repeated_wrong_codes_cool_down_ending_queued_requests_until_the_oldest_leaves_the_window()
{
    let host = Host::new("u1", Vec::new());
    let registry = PairingRegistry::new(host.clone(), Vec::new(), Vec::new());
    let wrong = || {
        registry
            .respond(&first_request(&registry), Some("000000"), |_| {})
            .unwrap()
    };
    let _first = registry.request(candidate("k1", "phone-1"), CancellationToken::new());
    assert_eq!(wrong(), PairingAnswer::Mismatch);
    host.advance(1_000);
    let _second = registry.request(candidate("k2", "phone-2"), CancellationToken::new());
    assert_eq!(wrong(), PairingAnswer::Mismatch);
    let _third = registry.request(candidate("k3", "phone-3"), CancellationToken::new());
    let queued = registry.request(candidate("k4", "phone-4"), CancellationToken::new());
    assert_eq!(wrong(), PairingAnswer::Locked);
    assert_eq!(queued.await, PairingOutcome::Cooldown);
    assert!(registry.pending_requests().is_empty());

    // 冷却期不弹确认框；最早那次输错移出窗口后恢复
    assert_eq!(
        registry
            .request(candidate("k5", "phone-5"), CancellationToken::new())
            .await,
        PairingOutcome::Cooldown
    );
    host.advance(MISMATCH_WINDOW_MS);
    let next = registry.request(candidate("k5", "phone-5"), CancellationToken::new());
    assert_eq!(
        registry
            .respond(&first_request(&registry), Some("123456"), |_| {})
            .unwrap(),
        PairingAnswer::Approved
    );
    assert_eq!(next.await, PairingOutcome::Approved);
}

#[tokio::test]
async fn a_correct_code_clears_the_wrong_code_history() {
    let host = Host::new("u1", Vec::new());
    let registry = PairingRegistry::new(host.clone(), Vec::new(), Vec::new());
    for (index, code) in ["000000", "000000", "123456", "000000", "000000"]
        .into_iter()
        .enumerate()
    {
        let _outcome = registry.request(
            candidate(&format!("k{index}"), &format!("phone-{index}")),
            CancellationToken::new(),
        );
        registry
            .respond(&first_request(&registry), Some(code), |_| {})
            .unwrap();
    }
    let _outcome = registry.request(candidate("k9", "phone-9"), CancellationToken::new());
    assert_eq!(registry.pending_requests().len(), 1);
}

#[tokio::test]
async fn unpair_by_public_key_removes_only_current_user_device_and_clears_stale_revocation() {
    let host = Host::new("u1", Vec::new());
    let registry = PairingRegistry::new(host.clone(), Vec::new(), Vec::new());
    let _outcome = registry.request(candidate("pk-self", "phone-self"), CancellationToken::new());
    registry
        .respond(&first_request(&registry), Some("123456"), |_| {})
        .unwrap();
    let _outcome = registry.request(
        candidate("pk-other", "phone-other"),
        CancellationToken::new(),
    );
    registry
        .respond(&first_request(&registry), Some("123456"), |_| {})
        .unwrap();
    assert_eq!(registry.trusted_devices().len(), 2);

    assert!(registry.unpair_by_public_key("pk-self").unwrap());
    assert!(!registry.is_trusted("pk-self"));
    assert!(registry.is_trusted("pk-other"));
    assert_eq!(registry.trusted_devices().len(), 1);
    assert_eq!(host.persisted().len(), 1);
    assert!(host.revocations().is_empty());

    // 重复解绑幂等返回 false
    assert!(!registry.unpair_by_public_key("pk-self").unwrap());
}
