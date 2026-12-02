//! 请求处理层（一行进、一行出，不经 socket）：
//! 场景 1（hello）、2（标准错误）、8（权限与各种业务错误）、9（读取也拒）、
//! 12（编号表与搜索），以及 `apps.list` 的规则。全部用假系统。

mod common;

use common::*;
use cu_helper::service::{Peer, Service};
use cu_protocol::{
    AppEntry, AppFindResult, AppStateResult, AppsListResult, BlockReason, ErrorCode, HelloResult,
    PeerCheck, PermissionKind,
};
use serde_json::json;
use std::time::Duration;

fn state_params(bundle_id: &str) -> Option<serde_json::Value> {
    Some(json!({ "bundle_id": bundle_id }))
}

fn state_of(service: &Service<FakeSystem>, params: serde_json::Value) -> AppStateResult {
    result_of(&call(service, "app.state", Some(params)))
}

fn find_in(service: &Service<FakeSystem>, params: serde_json::Value) -> AppFindResult {
    result_of(&call(service, "app.find", Some(params)))
}

// ---------- 场景 1：hello ----------

#[test]
fn hello_回报协议版本与同一用户核对() {
    let reply = call(&service(FakeSystem::new()), "hello", None);
    let hello: HelloResult = result_of(&reply);
    assert_eq!(hello.protocol_version, 1);
    assert_eq!(reply["result"]["peer_check"], "same_user");
    assert_eq!(hello.helper_version, env!("CARGO_PKG_VERSION"));
    assert_eq!(hello.os_version, "15.3.1");
    assert!(hello.can_capture_window);
}

#[test]
fn hello_正式核对回报_team() {
    let mut system = FakeSystem::new();
    system.can_capture = false;
    let service = Service::new(system, test_limits(), PeerCheck::Team);
    let reply = call(&service, "hello", None);
    assert_eq!(reply["result"]["peer_check"], "team");
    assert_eq!(reply["result"]["can_capture_window"], false);
}

// ---------- 场景 2：标准错误，之后照常 ----------

#[test]
fn 坏_json_回_32700_且_id_为_null_之后照常() {
    let service = service(FakeSystem::new());
    for bad in ["{这不是 JSON", "[1, 2"] {
        let reply = parse_reply(
            &service
                .handle_line(bad, PEER)
                .unwrap_or_else(|| panic!("坏 JSON 也要回复：{bad:?}")),
        );
        assert_eq!(rpc_code(&reply), -32700, "{bad:?}：{reply}");
        assert!(reply["id"].is_null(), "{reply}");
    }
    let hello: HelloResult = result_of(&call(&service, "hello", None));
    assert_eq!(hello.protocol_version, 1);
}

#[test]
fn 不存在的方法回_32601_带原_id() {
    let service = service(FakeSystem::new());
    let line = request_line(json!("abc"), "no.such", None);
    let reply = parse_reply(&service.handle_line(&line, PEER).expect("要回复"));
    assert_eq!(rpc_code(&reply), -32601);
    assert_eq!(reply["id"], "abc");
}

#[test]
fn 缺参数或参数不对回_32602_之后照常() {
    let service = service(FakeSystem::new().with_app(textedit()));
    let cases = [
        ("app.windows", None),
        ("app.windows", Some(json!({}))),
        ("app.windows", Some(json!({ "bundle_id": 5 }))),
        ("app.state", None),
        ("app.state", Some(json!({}))),
        (
            "app.state",
            Some(json!({ "bundle_id": TEXTEDIT, "max_elements": "很多" })),
        ),
        // 缺 window_id
        (
            "app.find",
            Some(json!({ "bundle_id": TEXTEDIT, "text": "保存" })),
        ),
        // role 与 text 一个都没给
        (
            "app.find",
            Some(json!({ "bundle_id": TEXTEDIT, "window_id": DOC_WINDOW })),
        ),
        ("permissions.request", Some(json!({}))),
        ("permissions.request", Some(json!({ "kind": "camera" }))),
    ];
    for (i, (method, params)) in cases.into_iter().enumerate() {
        let line = request_line(json!(i), method, params.clone());
        let reply = parse_reply(&service.handle_line(&line, PEER).expect("要回复"));
        assert_eq!(rpc_code(&reply), -32602, "{method} {params:?}：{reply}");
        assert_eq!(reply["id"], i, "{reply}");
    }
    let hello: HelloResult = result_of(&call(&service, "hello", None));
    assert_eq!(hello.protocol_version, 1);
}

// ---------- 场景 8：权限与业务错误 ----------

#[test]
fn 缺辅助功能时_app_state_报_permission_missing_写明缺哪项() {
    let service = service(
        FakeSystem::new()
            .with_app(textedit())
            .without(PermissionKind::Accessibility),
    );
    let reply = call(&service, "app.state", state_params(TEXTEDIT));
    assert_eq!(business_code(&reply), "permission_missing");
    assert_eq!(reply["error"]["data"]["permission"], "accessibility");
}

#[test]
fn 缺屏幕录制但要截图时元素照常截图一栏报缺权限() {
    let service = service(
        FakeSystem::new()
            .with_app(textedit())
            .without(PermissionKind::ScreenRecording),
    );
    let state = state_of(&service, json!({ "bundle_id": TEXTEDIT, "screenshot": {} }));
    assert_eq!(state.total_elements, 6);
    assert_eq!(state.elements.len(), 6);
    assert!(state.screenshot.is_none());
    let error = state.screenshot_error.expect("截图一栏要写明错误");
    assert_eq!(error.code, ErrorCode::PermissionMissing);
    assert_eq!(error.permission, Some(PermissionKind::ScreenRecording));
}

#[test]
fn 应用在运行但没有窗口报_window_unavailable() {
    let service = service(FakeSystem::new().with_app(app(
        "com.example.nowindow",
        "没有窗口",
        600,
        Vec::new(),
    )));
    let reply = call(&service, "app.state", state_params("com.example.nowindow"));
    assert_eq!(business_code(&reply), "window_unavailable");
}

#[test]
fn 没先_state_就_find_报_no_state() {
    let service = service(FakeSystem::new().with_app(textedit()));
    let reply = call(
        &service,
        "app.find",
        Some(json!({ "bundle_id": TEXTEDIT, "window_id": DOC_WINDOW, "text": "保存" })),
    );
    assert_eq!(business_code(&reply), "no_state");
}

#[test]
fn 包名不存在报_app_not_found() {
    let service = service(FakeSystem::new().with_app(textedit()));
    let reply = call(&service, "app.state", state_params("com.example.nope"));
    assert_eq!(business_code(&reply), "app_not_found");
}

// ---------- 场景 9：读取也拒 ----------

fn keychain() -> FakeApp {
    app(
        "com.apple.keychainaccess",
        "钥匙串访问",
        700,
        vec![window(71, true, document_tree())],
    )
}

fn ftai_release() -> FakeApp {
    app(
        "tech.ft.ftai-desktop",
        "FtAi Desktop",
        701,
        vec![window(72, true, document_tree())],
    )
}

#[test]
fn 拒绝清单里的应用读取也拒() {
    let service = service(
        FakeSystem::new()
            .with_app(keychain())
            .with_app(ftai_release()),
    );

    let reply = call(
        &service,
        "app.state",
        state_params("com.apple.keychainaccess"),
    );
    assert_eq!(business_code(&reply), "blocked_app");
    assert_eq!(reply["error"]["data"]["reason"], "credentials");
    let reply = call(
        &service,
        "app.windows",
        Some(json!({ "bundle_id": "com.apple.keychainaccess" })),
    );
    assert_eq!(business_code(&reply), "blocked_app");

    let reply = call(&service, "app.state", state_params("tech.ft.ftai-desktop"));
    assert_eq!(business_code(&reply), "self_app");
    let reply = call(
        &service,
        "app.windows",
        Some(json!({ "bundle_id": "tech.ft.ftai-desktop" })),
    );
    assert_eq!(business_code(&reply), "self_app");
}

#[test]
fn 调用方的祖先是目标应用时判_self_app() {
    // 开发版 FtAi：Electron 默认包名，主进程 100；调用方 4242 → 300 → 100。
    let system = FakeSystem::new()
        .with_app(app(
            "com.github.Electron",
            "Electron",
            100,
            vec![window(81, true, document_tree())],
        ))
        .with_parent(4242, 300)
        .with_parent(300, 100)
        .with_parent(100, 1);
    let service = service(system);

    let reply = call_as(
        &service,
        PEER,
        "app.state",
        state_params("com.github.Electron"),
    );
    assert_eq!(business_code(&reply), "self_app");

    // 换一个与它无关的调用方：同一个应用照常读，说明拦的依据是进程链而不是包名。
    let stranger = Peer {
        pid: 5555,
        uid: PEER.uid,
    };
    let reply = call_as(
        &service,
        stranger,
        "app.state",
        state_params("com.github.Electron"),
    );
    let state: AppStateResult = result_of(&reply);
    assert_eq!(state.total_elements, 6);
}

// ---------- 场景 12：编号表与搜索 ----------

#[test]
fn 编号覆盖整个窗口而摘要只列前_k_个() {
    let service = service(FakeSystem::new().with_app(textedit()));
    let state = state_of(
        &service,
        json!({ "bundle_id": TEXTEDIT, "max_elements": 2 }),
    );
    assert_eq!(state.app.bundle_id, TEXTEDIT);
    assert_eq!(state.app.pid, 501);
    assert_eq!(state.window_id, DOC_WINDOW);
    assert!(!state.launched, "应用本来就在运行");
    assert_eq!(state.total_elements, 6, "编号表覆盖整个窗口");
    let numbers: Vec<u32> = state.elements.iter().map(|e| e.index).collect();
    assert_eq!(numbers, [1, 2], "摘要是编号表的前 K 个");
}

#[test]
fn 焦点元素与选中文字随结果返回() {
    let service = service(FakeSystem::new().with_app(textedit()));
    let state = state_of(&service, json!({ "bundle_id": TEXTEDIT }));
    let focused = state.focused.expect("要带焦点元素");
    assert_eq!(focused.value.as_deref(), Some("正文内容"));
    assert_eq!(state.selected_text.as_deref(), Some("内容"));
}

#[test]
fn 空的可写输入框与焦点随_state_结果返回() {
    // 聊天输入框：空的、没有动作、值可写、有焦点。
    let root = window_node()
        .child(button("发送"))
        .child(n("AXScrollArea").child(n("AXTextArea").settable().focused()))
        .build();
    let service = service(FakeSystem::new().with_app(app(
        "com.example.chat",
        "聊天",
        680,
        vec![window(76, true, root)],
    )));
    let reply = call(&service, "app.state", state_params("com.example.chat"));
    let state: AppStateResult = result_of(&reply);
    assert_eq!(state.total_elements, 2, "{:#?}", state.elements);
    let input = state
        .elements
        .iter()
        .find(|e| e.role == "AXTextArea")
        .expect("空输入框要编号");
    assert!(input.value_settable);
    assert_eq!(
        state.focused.as_ref().map(|e| e.index),
        Some(input.index),
        "焦点指向输入框"
    );

    // 线上字段名。
    let wire = reply["result"]["elements"]
        .as_array()
        .expect("elements 是数组")
        .iter()
        .find(|e| e["role"] == "AXTextArea")
        .expect("线上也有输入框");
    assert_eq!(wire["value_settable"], true, "{wire}");
}

#[test]
fn 不给_max_elements_时摘要默认_100_个() {
    let service = service(FakeSystem::new().with_app(app(
        "com.example.many",
        "很多按钮",
        610,
        vec![window(61, true, flat_window("按钮", 150, Duration::ZERO))],
    )));
    let state = state_of(&service, json!({ "bundle_id": "com.example.many" }));
    assert_eq!(state.total_elements, 150);
    assert_eq!(state.elements.len(), 100);
}

#[test]
fn 不给_window_id_时读主窗口() {
    let service = service(FakeSystem::new().with_app(app(
        "com.example.two",
        "两个窗口",
        620,
        vec![
            window(21, false, window_node().child(button("副窗口按钮")).build()),
            window(22, true, window_node().child(button("主窗口按钮")).build()),
        ],
    )));
    let state = state_of(&service, json!({ "bundle_id": "com.example.two" }));
    assert_eq!(state.window_id, 22);
    assert_eq!(state.elements[0].title.as_deref(), Some("主窗口按钮"));

    let state = state_of(
        &service,
        json!({ "bundle_id": "com.example.two", "window_id": 21 }),
    );
    assert_eq!(state.window_id, 21);
    assert_eq!(state.elements[0].title.as_deref(), Some("副窗口按钮"));
}

/// 6 个元素里有 4 个带「下载」。摘要只列 3 个时，至少有一个匹配在摘要之外。
fn download_app() -> FakeApp {
    let root = window_node()
        .child(button("下载"))
        .child(button("上传"))
        .child(n("AXStaticText").value("下载项目"))
        .child(
            n("AXButton")
                .description("打开下载文件夹")
                .actions(&["AXPress"]),
        )
        .child(button("下载全部"))
        .child(button("设置"))
        .build();
    app(
        "com.example.download",
        "下载器",
        630,
        vec![window(31, true, root)],
    )
}

#[test]
fn find_返回同一张编号表里的已有编号() {
    let service = service(FakeSystem::new().with_app(download_app()));
    let state = state_of(
        &service,
        json!({ "bundle_id": "com.example.download", "max_elements": 3 }),
    );
    assert_eq!(state.total_elements, 6);

    let params = json!({ "bundle_id": "com.example.download", "window_id": 31, "text": "下载" });
    let found = find_in(&service, params.clone()).elements;
    assert_eq!(found.len(), 4, "{found:#?}");

    let mut numbers: Vec<u32> = found.iter().map(|e| e.index).collect();
    numbers.sort_unstable();
    numbers.dedup();
    assert_eq!(numbers.len(), 4, "编号不重复");
    assert!(
        numbers.iter().all(|n| (1..=6).contains(n)),
        "编号都在表里：{numbers:?}"
    );
    assert!(
        numbers.iter().any(|&n| n > 3),
        "摘要之外的元素也能搜到，用的是表里的编号"
    );

    // 摘要里能看到的，编号与 state 给的一致。
    for element in &found {
        if let Some(shown) = state.elements.iter().find(|e| e.index == element.index) {
            assert_eq!(shown, element, "同一个编号必须是同一个元素");
        }
    }

    // 再搜一次，编号不变：不另编新号。
    assert_eq!(find_in(&service, params).elements, found);
}

#[test]
fn find_不给_limit_时最多返回_20_个() {
    let service = service(FakeSystem::new().with_app(app(
        "com.example.many",
        "很多按钮",
        610,
        vec![window(61, true, flat_window("项", 30, Duration::ZERO))],
    )));
    state_of(&service, json!({ "bundle_id": "com.example.many" }));
    let found = find_in(
        &service,
        json!({ "bundle_id": "com.example.many", "window_id": 61, "text": "项" }),
    );
    assert_eq!(found.elements.len(), 20);
}

// ---------- apps.list ----------

/// 覆盖三条规则的样本：合并去重、拒绝清单照常列出、自己不列。
fn app_list_system() -> FakeSystem {
    FakeSystem::new()
        // 运行中且已安装：只出现一次，带 pid。
        .with_app(textedit())
        // 已安装没运行。
        .with_app(installed_app("com.apple.calculator", "计算器"))
        // 运行中但不在应用目录里：也要列出。
        .with_app(running_only_app("com.example.portable", "便携应用", 660))
        // 拒绝清单里的：照常列出，带原因。
        .with_app(app(
            "com.apple.keychainaccess",
            "钥匙串访问",
            700,
            Vec::new(),
        ))
        .with_app(installed_app("com.apple.systempreferences", "系统设置"))
        // 自己，按包名认：FtAi 正式版、小程序正式版与开发版。
        .with_app(app("tech.ft.ftai-desktop", "FtAi Desktop", 701, Vec::new()))
        .with_app(installed_app(
            "tech.ft.ftai-desktop.computer-use",
            "FtAi 电脑操控",
        ))
        .with_app(running_only_app(
            "tech.ft.ftai-desktop.computer-use.dev",
            "FtAi 电脑操控（开发版）",
            702,
        ))
        // 自己，按进程链认：开发版 FtAi 用 Electron 默认包名，主进程 100 是调用方 4242 的祖先。
        .with_app(app("com.github.Electron", "Electron", 100, Vec::new()))
        .with_parent(4242, 300)
        .with_parent(300, 100)
        .with_parent(100, 1)
}

fn list_apps(service: &Service<FakeSystem>, peer: Peer) -> Vec<AppEntry> {
    result_of::<AppsListResult>(&call_as(service, peer, "apps.list", None)).apps
}

/// 取某个包名的那一条，并核对它恰好出现一次。
fn entry<'a>(apps: &'a [AppEntry], bundle_id: &str) -> &'a AppEntry {
    let matched: Vec<&AppEntry> = apps.iter().filter(|a| a.bundle_id == bundle_id).collect();
    assert_eq!(matched.len(), 1, "{bundle_id} 应恰好出现一次：{apps:#?}");
    matched[0]
}

#[test]
fn apps_list_合并运行中与已安装_同一包名只出现一次() {
    let apps = list_apps(&service(app_list_system()), PEER);

    let textedit = entry(&apps, TEXTEDIT);
    assert!(textedit.running);
    assert_eq!(textedit.pid, Some(501), "运行中的那条带 pid");
    assert_eq!(textedit.name, "文本编辑");
    assert_eq!(textedit.blocked, None);

    let calculator = entry(&apps, "com.apple.calculator");
    assert!(!calculator.running);
    assert_eq!(calculator.pid, None);

    let portable = entry(&apps, "com.example.portable");
    assert!(portable.running);
    assert_eq!(portable.pid, Some(660));
}

#[test]
fn apps_list_拒绝清单里的应用照常列出并带原因() {
    let service = service(app_list_system());
    let apps = list_apps(&service, PEER);
    assert_eq!(
        entry(&apps, "com.apple.keychainaccess").blocked,
        Some(BlockReason::Credentials)
    );
    assert_eq!(
        entry(&apps, "com.apple.systempreferences").blocked,
        Some(BlockReason::SystemSettings)
    );

    // 线上格式：blocked 是原因字符串；没被拒的不带这个字段。
    let reply = call_as(&service, PEER, "apps.list", None);
    let wire = reply["result"]["apps"].as_array().expect("apps 是数组");
    let keychain = wire
        .iter()
        .find(|a| a["bundle_id"] == "com.apple.keychainaccess")
        .expect("钥匙串照常列出");
    assert_eq!(keychain["blocked"], "credentials");
    let textedit = wire
        .iter()
        .find(|a| a["bundle_id"] == TEXTEDIT)
        .expect("文本编辑在列表里");
    assert!(textedit.get("blocked").is_none(), "{textedit}");
}

#[test]
fn apps_list_不列自己_判定与_self_app_相同() {
    let service = service(app_list_system());

    let apps = list_apps(&service, PEER);
    let mut listed: Vec<&str> = apps.iter().map(|a| a.bundle_id.as_str()).collect();
    listed.sort_unstable();
    assert_eq!(
        listed,
        [
            "com.apple.TextEdit",
            "com.apple.calculator",
            "com.apple.keychainaccess",
            "com.apple.systempreferences",
            "com.example.portable",
        ],
        "FtAi、小程序（正式与开发版）与调用方祖先链上的 Electron 都不列"
    );

    // 换一个不是 FtAi 子孙的调用方：Electron 只是普通应用，照常列出；按包名认的自己仍不列。
    let stranger = Peer {
        pid: 5555,
        uid: PEER.uid,
    };
    let apps = list_apps(&service, stranger);
    assert_eq!(entry(&apps, "com.github.Electron").pid, Some(100));
    assert!(
        apps.iter().all(|a| a.bundle_id != "tech.ft.ftai-desktop"),
        "{apps:#?}"
    );
}
