//! 对远程控制的控制端放开的宿主协议方法（docs/rust-host/remote-control.md「虚拟宿主协议连接」）：用宿主真实的组合（不带插件进程与
//! 导入器，未登录）列出来，与同目录的 controller-methods.txt 比对。新增或减少放开的方法都要改这份清单，评审时一眼看得到；
//! 核对过改动后以 `UPDATE_GENERATED=1` 重写。另外守住几条边界：终端与文件、账号与凭据、远程控制自身与 TS 插件的方法，
//! 以及改会话的权限预设，一个都不能放开。

#[path = "support/composed.rs"]
mod composed;

use composed::compose;

const LIST: &str = "tests/controller-methods.txt";

/// 不能对控制端放开的命名空间。
const CLOSED_NAMESPACES: &[&str] = &[
    "terminal",
    "ftaiFiles",
    "ftaiGit",
    "ftaiWorktree",
    "ftaiWorkspaceChanges",
    "ftaiAccount",
    "providers",
    "pluginCredentials",
    "ftaiDataSources",
    "ftaiRemoteControl",
    "pluginRemote",
];

#[tokio::test]
async fn the_methods_opened_to_controllers_match_the_list() {
    let root = tempfile::tempdir().unwrap();
    let workspace = root.path().join("workspace");
    std::fs::create_dir_all(&workspace).unwrap();
    let paths = ftai_host::Paths {
        data_home: root.path().join("host"),
        ftai_home: root.path().join("ftai"),
        agents_home: root.path().join("agents"),
        install: Default::default(),
    };
    let (app, remote, names) = compose(&paths, &workspace).await;
    // 声明里有没登记过的名字时插件起不来，这里先看出来
    for name in &names {
        assert_eq!(
            app.settled(name).await.unwrap(),
            ftai_framework::PluginStatus::Active,
            "{name}"
        );
    }
    let methods = remote.controller_methods();
    for method in &methods {
        let namespace = method.name.split('.').next().unwrap();
        assert!(
            !CLOSED_NAMESPACES.contains(&namespace) && method.name != "session.setPermissionPreset",
            "`{}` must not be opened to controllers",
            method.name
        );
    }
    let mut listed = String::from(
        "# 对远程控制的控制端放开的宿主协议方法，由 controller_methods.rs 比对；流式方法标 (stream)。\n",
    );
    for method in &methods {
        listed.push_str(method.name);
        if method.stream {
            listed.push_str(" (stream)");
        }
        listed.push('\n');
    }
    let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join(LIST);
    if std::env::var("UPDATE_GENERATED").as_deref() == Ok("1") {
        std::fs::write(&path, &listed).unwrap();
    }
    let checked_in = std::fs::read_to_string(&path).unwrap_or_default();
    assert_eq!(
        checked_in, listed,
        "the methods opened to controllers changed; review the change, then rerun with UPDATE_GENERATED=1"
    );
    app.shutdown();
}
