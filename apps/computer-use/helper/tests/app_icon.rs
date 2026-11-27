//! 画中画：`app.icon` 回应用图标（小尺寸 PNG，base64），给画中画的卡片用。
//!
//! 场景「卡片出现时：卡片带应用图标；取不到图标时没有图标，不报错」的小程序一半：
//! 回 PNG、边长 `APP_ICON_SIZE`；应用不存在时报 `app_not_found`；不是模型的工具，不过让路。

mod common;

use common::*;
use cu_protocol::{APP_ICON_SIZE, AppIconResult};
use serde_json::{Value, json};
use std::time::Duration;

/// 标准 base64（带补齐），只给测试比对用：小程序这一侧用什么库编码不归测试管。
fn base64(bytes: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::new();
    for chunk in bytes.chunks(3) {
        let b = [
            chunk[0],
            *chunk.get(1).unwrap_or(&0),
            *chunk.get(2).unwrap_or(&0),
        ];
        let n = (u32::from(b[0]) << 16) | (u32::from(b[1]) << 8) | u32::from(b[2]);
        out.push(TABLE[(n >> 18) as usize & 63] as char);
        out.push(TABLE[(n >> 12) as usize & 63] as char);
        out.push(if chunk.len() > 1 {
            TABLE[(n >> 6) as usize & 63] as char
        } else {
            '='
        });
        out.push(if chunk.len() > 2 {
            TABLE[n as usize & 63] as char
        } else {
            '='
        });
    }
    out
}

fn icon(service: &cu_helper::service::Service<FakeSystem>, bundle_id: &str) -> Value {
    call(service, "app.icon", Some(json!({ "bundle_id": bundle_id })))
}

#[test]
fn 图标边长是_64_像素() {
    // 画中画完成效果里的应用图标是 32 点，2 倍屏取 64。
    assert_eq!(APP_ICON_SIZE, 64);
    let system = FakeSystem::new().with_app(textedit());
    let view = system.view_handles();
    let service = service(system);

    let _ = icon(&service, TEXTEDIT);

    assert_eq!(
        *view.icon_requests.lock().unwrap(),
        vec![(TEXTEDIT.to_string(), APP_ICON_SIZE)]
    );
}

#[test]
fn 回这个应用的图标_png_用_base64() {
    let service = service(FakeSystem::new().with_app(textedit()));

    let reply = icon(&service, TEXTEDIT);

    let result: AppIconResult = result_of(&reply);
    assert_eq!(result.png, base64(&fake_icon_png(TEXTEDIT, APP_ICON_SIZE)));
    assert_eq!(
        serde_json::to_value(&result).unwrap(),
        json!({ "png": result.png }),
        "结果只有 png 一个字段"
    );
}

#[test]
fn 包名不区分大小写_已安装没运行的应用也有图标() {
    let service = service(
        FakeSystem::new()
            .with_app(textedit())
            .with_app(installed_app("com.apple.Maps", "地图")),
    );

    let upper: AppIconResult = result_of(&icon(&service, &TEXTEDIT.to_ascii_uppercase()));
    let maps: AppIconResult = result_of(&icon(&service, "com.apple.Maps"));

    assert_eq!(upper.png, base64(&fake_icon_png(TEXTEDIT, APP_ICON_SIZE)));
    assert_eq!(
        maps.png,
        base64(&fake_icon_png("com.apple.Maps", APP_ICON_SIZE))
    );
}

#[test]
fn 没有这个应用_报应用不存在() {
    let service = service(FakeSystem::new().with_app(textedit()));

    let reply = icon(&service, "com.example.Missing");

    assert_eq!(business_code(&reply), "app_not_found", "{reply}");
}

#[test]
fn 取图标不过让路() {
    // 用户正在操作文本编辑：受管的调用会回 user_interacting；取图标不碰应用，照常回。
    let service = service(
        FakeSystem::new()
            .with_app(textedit())
            .with_app_interaction(TEXTEDIT_PID, Duration::ZERO),
    );

    let reply = icon(&service, TEXTEDIT);

    assert!(reply.get("error").is_none(), "{reply}");
}
