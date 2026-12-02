//! 动作之后另一个应用（如被天气 App 打开的浏览器）跳到了前台。
//!
//! `FocusStolen.other_app` 标明抢前台的不是被操作的应用。给模型的文字要把这件事说清楚，
//! 模型才知道自己的动作打开了别的应用；目标自己跳上来时的说法不变。
//! 线上形状：`other_app` 为假时不写，旧的回报与旧版插件都照常。

use cu_protocol::FocusStolen;
use serde_json::json;

fn stolen(by: &str, other_app: bool) -> FocusStolen {
    FocusStolen {
        by: by.to_string(),
        restored: true,
        other_app,
    }
}

#[test]
fn 线上形状_不是别的应用时不写这个字段_旧回报读得出() {
    let wire = serde_json::to_value(stolen("com.apple.weather", false)).unwrap();
    assert_eq!(wire, json!({ "by": "com.apple.weather", "restored": true }));

    let old: FocusStolen =
        serde_json::from_value(json!({ "by": "com.apple.weather", "restored": false })).unwrap();
    assert!(
        !old.other_app,
        "旧版小程序的回报没有这个字段，按目标自己跳上来读"
    );

    let wire = serde_json::to_value(stolen("com.google.Chrome", true)).unwrap();
    assert_eq!(
        wire,
        json!({ "by": "com.google.Chrome", "restored": true, "other_app": true })
    );
}
