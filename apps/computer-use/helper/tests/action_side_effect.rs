//! 动作被系统拒绝时，先核对有没有副作用。
//!
//! 真机上点击访达侧栏的单元格，系统回 `-25205`（**属性**不支持），但导航实际成功了。
//! 现在的实现把系统错误一律翻译成 `action_unsupported`，调用方会以为没做成。
//! 同一个错误码在滚动上确实是「什么也没发生」，所以只能靠「窗口标题变没变」区分。
//!
//! `-25206`（**动作**不支持）与 `-25202`（元素失效）不受影响，照旧报错、不做额外核对。

mod common;

use common::*;
use cu_helper::service::Service;
use cu_helper::system::{AxError, AxNode};
use cu_protocol::{ActionReport, AppStateResult, PeerCheck};
use serde_json::json;
use std::collections::HashMap;
use std::sync::{Arc, Mutex};

/// 访达式的窗口，里面只有一个侧栏单元格。
///
/// 动作列表按真机实测只给 `AXOpen`：访达侧栏的 `AXCell` 真机上就只报这一个动作，
/// 没有 `AXPress`。点它是靠「没有 `AXPress` 时退回第一个非滚动动作」这条规则落到
/// `AXOpen` 上的（见 `actions.rs` 里侧栏单元格那几条）。曾经为了让它走 `AXPress`
/// 而把动作列表改成 `["AXPress", "AXOpen"]`，那条依据是错的，已改回。
fn sidebar_cell(
    titles: Arc<Mutex<HashMap<u32, String>>>,
    error: AxError,
    changes_title: bool,
) -> FakeNode {
    let cell = n("AXCell")
        .title("下载")
        .actions(&["AXOpen"])
        .frame(150.0, 260.0, 200.0, 40.0)
        .action_fails(error);
    let cell = if changes_title {
        // 导航生效：窗口标题变成点了的那个位置。
        cell.changes_window_title(titles, DOC_WINDOW, "下载")
    } else {
        cell
    };
    window_node().node(cell.build()).build()
}

/// 建系统、读编号表、点那个单元格。
fn click_cell(error: AxError, changes_title: bool) -> serde_json::Value {
    let system = FakeSystem::new();
    let titles = system.window_titles.clone();
    let root = sidebar_cell(titles, error, changes_title);
    let service = Service::new(
        system.with_app(app(
            TEXTEDIT,
            "访达",
            501,
            vec![window(DOC_WINDOW, true, root)],
        )),
        test_limits(),
        PeerCheck::SameUser,
    );
    let state: AppStateResult = result_of(&call(
        &service,
        "app.state",
        Some(json!({ "bundle_id": TEXTEDIT, "window_id": DOC_WINDOW })),
    ));
    let index = state
        .elements
        .iter()
        .find(|element| element.role == "AXCell")
        .expect("编号表里要有那个单元格")
        .index;
    call(
        &service,
        "app.click",
        Some(json!({
            "bundle_id": TEXTEDIT, "window_id": DOC_WINDOW, "element": index
        })),
    )
}

#[test]
fn 动作报属性不支持但窗口标题变了_按成功返回且核对为真() {
    let reply = click_cell(AxError::Other(-25205), true);
    assert!(
        reply.get("error").is_none(),
        "导航实际生效了，不能报失败：{reply}"
    );
    let report: ActionReport = result_of(&reply);
    assert!(
        report.confirmed,
        "窗口标题变了，说明动作做成了，核对应当为真：{report:?}"
    );
}

#[test]
fn 守卫_元素失效_照旧报_stale_element() {
    let reply = click_cell(AxError::Invalid, true);
    assert_eq!(
        business_code(&reply),
        "stale_element",
        "元素没了与动作被拒是两回事：{reply}"
    );
}

#[test]
fn 动作报属性不支持但勾选状态变了_按成功返回且核对为真() {
    // 勾选框：系统回 -25205（属性不支持），但动作之后它的 selected 从 false 变成 true，
    // 窗口标题没变。副作用不只在窗口标题上，元素自己的状态变了同样说明动作做成了。
    let check = n("AXCheckBox")
        .title("启用")
        .actions(&["AXPress"])
        .frame(150.0, 260.0, 200.0, 30.0)
        .action_fails(AxError::Other(-25205))
        .selects_on_action(true)
        .build();
    let system = FakeSystem::new();
    let titles = system.window_titles.clone();
    let service = Service::new(
        system.with_app(app(
            TEXTEDIT,
            "系统设置",
            501,
            vec![window(
                DOC_WINDOW,
                true,
                window_node().node(check.clone()).build(),
            )],
        )),
        test_limits(),
        PeerCheck::SameUser,
    );
    let state: AppStateResult = result_of(&call(
        &service,
        "app.state",
        Some(json!({ "bundle_id": TEXTEDIT, "window_id": DOC_WINDOW })),
    ));
    let index = state
        .elements
        .iter()
        .find(|element| element.role == "AXCheckBox")
        .expect("编号表里要有那个勾选框")
        .index;

    let reply = call(
        &service,
        "app.click",
        Some(json!({
            "bundle_id": TEXTEDIT, "window_id": DOC_WINDOW, "element": index
        })),
    );
    assert!(
        titles.lock().unwrap().is_empty(),
        "这个场景里窗口标题没变，能报成功只能是因为元素自己的状态变了"
    );
    assert!(
        reply.get("error").is_none(),
        "勾选状态实际变了，不能报失败：{reply}"
    );
    let report: ActionReport = result_of(&reply);
    assert!(
        report.confirmed,
        "元素自己的状态变了，核对应当为真：{report:?}"
    );
    assert!(
        check.info().expect("假节点还读得到").selected,
        "假节点要把 selected 真的改掉，否则这条用例测不到东西"
    );
}
