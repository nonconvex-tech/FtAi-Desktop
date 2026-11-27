//! 画中画：「在屏幕上显示操控光标」开关的存取（宿主一侧，不起宿主）。
//!
//! 场景「『电脑操控』设置页关掉『在屏幕上显示操控光标』」里「默认是开着的」，与「设置开关」：
//! 开关要在宿主一侧生效，没打开设置页、界面没开时插件也按它决定显不显示光标。

use ftai_plugin_computer_use::cursor_setting::{
    CursorSetting, CursorSettingStore, SETTINGS_FILE, settings_path,
};
use serde_json::json;
use std::path::Path;

#[test]
fn 开关文件与始终允许的应用名单放在同一个目录() {
    assert_eq!(SETTINGS_FILE, "computer-use-settings.json");
    assert_eq!(
        settings_path(Path::new("/data/host/computer-use-apps.json")),
        Path::new("/data/host/computer-use-settings.json")
    );
}

#[test]
fn 默认开着_文件不存在时按开着算() {
    let dir = tempfile::tempdir().unwrap();
    let store = CursorSettingStore::new(dir.path().join(SETTINGS_FILE));
    assert!(store.show_cursor());
}

#[test]
fn 关掉之后_新起的存取也读到关着_再打开读到开着() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join(SETTINGS_FILE);

    CursorSettingStore::new(path.clone())
        .set_show_cursor(false)
        .unwrap();
    assert!(
        !CursorSettingStore::new(path.clone()).show_cursor(),
        "存在文件里，重启宿主后仍然关着"
    );

    CursorSettingStore::new(path.clone())
        .set_show_cursor(true)
        .unwrap();
    assert!(CursorSettingStore::new(path).show_cursor());
}

#[test]
fn 文件的形状是_show_cursor_一个字段() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join(SETTINGS_FILE);
    CursorSettingStore::new(path.clone())
        .set_show_cursor(false)
        .unwrap();

    let written: serde_json::Value =
        serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
    assert_eq!(written, json!({ "showCursor": false }));
    assert_eq!(
        serde_json::from_value::<CursorSetting>(written).unwrap(),
        CursorSetting { show_cursor: false }
    );
}

#[test]
fn 文件内容坏了按开着算() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join(SETTINGS_FILE);
    std::fs::write(&path, "{ 不是 JSON").unwrap();
    assert!(CursorSettingStore::new(path.clone()).show_cursor());

    std::fs::write(&path, r#"{ "showCursor": "关" }"#).unwrap();
    assert!(CursorSettingStore::new(path).show_cursor());
}
