//! 端到端加密的密码学部分，照 0.12 的 e2e.test.ts：与小程序（scripts/remote-e2e-vector.test.mts）及 0.12 共用同一组
//! 固定向量，各端线上格式一旦漂移就会在这里或那边失败；另测帧的重复、跳号、篡改与承诺校验。

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use ftai_plugin_remote_control::e2e::{
    Direction, E2eErrorCode, EncryptedFrame, FrameOpener, FrameSealer, Key, Transcript, commitment,
    decode_key, derive_client_session, derive_desktop_session, encode_key, finish_handshake,
    public_key_of, random_secret, sanitize_device_field, start_handshake,
};
use serde_json::{Value, json};

fn fill(byte: u8) -> Key {
    [byte; 32]
}

fn vector_transcript() -> Transcript {
    Transcript {
        device_id: "dev-1".into(),
        device_name: "iPhone".into(),
        client_static: public_key_of(&fill(1)),
        commitment: commitment(&public_key_of(&fill(2)), &fill(5)),
        desktop_static: public_key_of(&fill(3)),
        desktop_eph: public_key_of(&fill(4)),
        desktop_nonce: fill(6),
        client_eph: public_key_of(&fill(2)),
        client_nonce: fill(5),
    }
}

#[test]
fn the_fixed_vectors_shared_with_the_mini_program_give_the_same_commitment_keys_code_and_first_frame()
 {
    let transcript = vector_transcript();
    assert_eq!(
        encode_key(&transcript.commitment),
        "SoqAXc3xgfA0ylMdl3HvOgnWwjoSybfQbddtpaH1Bpo="
    );
    let desktop = derive_desktop_session(&fill(3), &fill(4), &transcript).unwrap();
    assert_eq!(
        encode_key(&desktop.client_to_desktop),
        "q+xcwtM+t81LThcV+IJzax9MtMlkzcvXVjIF86YknHI="
    );
    assert_eq!(
        encode_key(&desktop.desktop_to_client),
        "+/mzbj60zZVrMygrDhvEmZrA3qlldtKSShskE4dGG1c="
    );
    assert_eq!(desktop.verification_code, "390257");
    let frame = FrameSealer::new(&desktop.desktop_to_client, Direction::DesktopToClient)
        .seal(br#"{"method":"e2e/ready"}"#)
        .unwrap();
    assert_eq!(
        frame,
        EncryptedFrame {
            n: 0,
            ct: "ZvFvWSmPW+lIEzL7LYemBEQtd3df0u8bFxGOFe3vGsELBiWXfl8=".into()
        }
    );
    let client = derive_client_session(&fill(1), &fill(2), &transcript).unwrap();
    assert_eq!(client, desktop);
}

#[test]
fn frames_round_trip_drop_duplicates_and_reject_gaps_tampering_and_the_wrong_direction() {
    let key = random_secret().unwrap();
    let mut sealer = FrameSealer::new(&key, Direction::ClientToDesktop);
    let mut opener = FrameOpener::new(&key, Direction::ClientToDesktop);
    let first = json!(sealer.seal(b"one").unwrap());
    let second = json!(sealer.seal(b"two").unwrap());
    let third = json!(sealer.seal(b"three").unwrap());
    assert_eq!(opener.open(&first).unwrap().as_deref(), Some(&b"one"[..]));
    assert_eq!(opener.open(&first).unwrap(), None);
    assert!(opener.open(&third).is_err());
    assert!(
        FrameOpener::new(&key, Direction::DesktopToClient)
            .open(&first)
            .is_err()
    );
    assert!(
        opener
            .open(&json!({ "n": 1, "ct": STANDARD.encode([0; 24]) }))
            .is_err()
    );
    assert_eq!(opener.open(&second).unwrap().as_deref(), Some(&b"two"[..]));
}

fn client_hello(identity: &Key, eph: &Key, nonce: &Key, version: u64) -> Value {
    json!({
        "version": version,
        "deviceId": "dev-1",
        "deviceName": "  iPhone\n15 ",
        "clientStatic": encode_key(&public_key_of(identity)),
        "commitment": encode_key(&commitment(&public_key_of(eph), nonce)),
    })
}

#[test]
fn the_desktop_agrees_on_the_code_with_the_phone_and_encrypts_both_ways() {
    let desktop_identity = random_secret().unwrap();
    let phone = random_secret().unwrap();
    let eph = random_secret().unwrap();
    let nonce = fill(9);
    let (pending, reply) = start_handshake(
        &desktop_identity,
        &client_hello(&phone, &eph, &nonce, 1),
        |_| false,
    )
    .unwrap();
    let params = &reply["params"];
    assert_eq!(pending.hello.device_name, "iPhone15");
    let mut channel = finish_handshake(
        &desktop_identity,
        pending,
        &json!({ "clientEph": encode_key(&public_key_of(&eph)), "nonce": encode_key(&nonce) }),
    )
    .unwrap();
    let phone_keys = derive_client_session(
        &phone,
        &eph,
        &Transcript {
            device_id: "dev-1".into(),
            device_name: "iPhone15".into(),
            client_static: public_key_of(&phone),
            commitment: commitment(&public_key_of(&eph), &nonce),
            desktop_static: decode_key(params.get("desktopStatic")).unwrap(),
            desktop_eph: decode_key(params.get("desktopEph")).unwrap(),
            desktop_nonce: decode_key(params.get("nonce")).unwrap(),
            client_eph: public_key_of(&eph),
            client_nonce: nonce,
        },
    )
    .unwrap();
    assert_eq!(phone_keys.verification_code, channel.verification_code);
    let to_phone = json!(channel.sealer.seal(b"hi").unwrap());
    assert_eq!(
        FrameOpener::new(&phone_keys.desktop_to_client, Direction::DesktopToClient)
            .open(&to_phone)
            .unwrap()
            .as_deref(),
        Some(&b"hi"[..])
    );
}

#[test]
fn a_reveal_that_breaks_the_commitment_and_unsupported_versions_are_rejected() {
    let identity = random_secret().unwrap();
    let eph = random_secret().unwrap();
    let hello = client_hello(&random_secret().unwrap(), &eph, &fill(1), 1);
    let (pending, _) = start_handshake(&identity, &hello, |_| false).unwrap();
    let swapped = json!({
        "clientEph": encode_key(&public_key_of(&random_secret().unwrap())),
        "nonce": encode_key(&fill(1)),
    });
    assert_eq!(
        finish_handshake(&identity, pending, &swapped).err(),
        Some(E2eErrorCode::HandshakeFailed)
    );
    let future = client_hello(&random_secret().unwrap(), &eph, &fill(1), 2);
    assert_eq!(
        start_handshake(&identity, &future, |_| false).err(),
        Some(E2eErrorCode::UnsupportedVersion)
    );
}

#[test]
fn a_low_order_public_key_is_rejected() {
    let transcript = Transcript {
        client_eph: [0; 32],
        client_static: [0; 32],
        ..vector_transcript()
    };
    assert_eq!(
        derive_desktop_session(&fill(3), &fill(4), &transcript).err(),
        Some(E2eErrorCode::HandshakeFailed)
    );
}

#[test]
fn device_fields_are_sanitized_like_the_mini_program() {
    assert_eq!(sanitize_device_field("a\u{0}b\u{9f}c"), "abc");
    assert_eq!(sanitize_device_field(&"x".repeat(80)).chars().count(), 64);
}
