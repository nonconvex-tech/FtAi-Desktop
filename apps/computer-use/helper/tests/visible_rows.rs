//! 「打开」面板里找不到「取消」（照 Claude 改）。
//!
//! - 读状态只读容器报的「看得见的那部分」：列表的 `AXVisibleChildren`、表格与大纲的 `AXVisibleRows`，
//!   滚出可视区的行不读、不编号（实机：面板的文件列表 358 行只有 18 行看得见）；
//! - 编号表没读全时，`app.find` 的结果带上截断原因，宿主据此告诉模型「没读到的部分没搜」；
//! - 按坐标点击时，系统命中检测返回的元素不在编号表里、也不在表里那一点的元素里面（实机：面板底部隐藏的
//!   附属窗口里的弹出按钮压在「取消」上），就按编号表里那一点的元素点；
//! - 定向发键没法核对，报未确认（按键那部分在 `press_key.rs`）。

mod common;

use common::*;
use cu_helper::config::Limits;
use cu_helper::service::Service;
use cu_helper::system::visible_subset;
use cu_protocol::{ActionMethod, ActionReport, AppFindResult, PeerCheck, Truncation};
use serde_json::json;

// ---------- 选哪些子元素：纯函数 ----------

#[test]
fn 容器什么都不报_照旧是全部子元素() {
    assert_eq!(
        visible_subset(vec![1, 2, 3], None, None, None),
        vec![1, 2, 3]
    );
}

#[test]
fn 列表报了可见子元素_只读看得见的那几个() {
    assert_eq!(
        visible_subset(vec![1, 2, 3, 4, 5], Some(vec![3, 4]), None, None),
        vec![3, 4]
    );
}

#[test]
fn 整列滚出可视区_可见子元素是空的_一个都不读() {
    assert_eq!(
        visible_subset(vec![1, 2, 3], Some(Vec::new()), None, None),
        Vec::<i32>::new()
    );
}

#[test]
fn 表格报了可见行_去掉看不见的行_列与表头照留_顺序不变() {
    // 子元素：表头 10、行 1～5、列 20；看得见的是第 2、3 行。
    let children = vec![10, 1, 2, 3, 4, 5, 20];
    assert_eq!(
        visible_subset(children, None, Some(vec![1, 2, 3, 4, 5]), Some(vec![2, 3])),
        vec![10, 2, 3, 20]
    );
}

#[test]
fn 可见行与可见子元素都报_按可见行的规则_保留列与表头() {
    let children = vec![10, 1, 2, 3, 20];
    assert_eq!(
        visible_subset(
            children,
            Some(vec![2]),
            Some(vec![1, 2, 3]),
            Some(vec![2, 3])
        ),
        vec![10, 2, 3, 20]
    );
}

#[test]
fn 只报了可见行没报全部行_分不出哪些是行_退回可见子元素或全部() {
    assert_eq!(
        visible_subset(vec![1, 2, 3], None, None, Some(vec![2])),
        vec![1, 2, 3]
    );
    assert_eq!(
        visible_subset(vec![1, 2, 3], Some(vec![3]), None, Some(vec![2])),
        vec![3]
    );
}

// ---------- 读状态 ----------

/// 一个文件面板似的窗口：可滚动的文件列表（`rows` 行，只有前 `visible` 行看得见），后面是「取消」按钮。
fn panel_window(rows: usize, visible: Option<usize>) -> FakeNode {
    let mut list = n("AXList");
    for row in 0..rows {
        list = list.child(
            n("AXGroup")
                .frame(110.0, 220.0 + 20.0 * row as f64, 300.0, 20.0)
                .child(
                    n("AXTextField")
                        .value(&format!("文件{row}"))
                        .actions(&["AXOpen"])
                        .frame(120.0, 220.0 + 20.0 * row as f64, 200.0, 18.0),
                ),
        );
    }
    if let Some(visible) = visible {
        let indices: Vec<usize> = (0..visible).collect();
        list = list.visible_children(&indices);
    }
    window_node()
        .child(n("AXScrollArea").child(list))
        .child(button("取消").frame(700.0, 760.0, 74.0, 22.0))
        .build()
}

fn panel_service(root: FakeNode, max_nodes: usize) -> Service<FakeSystem> {
    let system = FakeSystem::new().with_app(app(
        TEXTEDIT,
        "文本编辑",
        TEXTEDIT_PID,
        vec![window(DOC_WINDOW, true, root)],
    ));
    let limits = Limits {
        max_nodes,
        ..test_limits()
    };
    Service::new(system, limits, PeerCheck::SameUser)
}

#[test]
fn 列表只报看得见的行_滚出去的行不编号_后面的取消读得到_不截断() {
    let service = panel_service(panel_window(300, Some(10)), 80);

    let state = read_state(&service);

    assert_eq!(
        state.truncated, None,
        "只读看得见的 10 行，80 个节点够用：{:?}",
        state.truncated
    );
    let values: Vec<&str> = state
        .elements
        .iter()
        .filter_map(|e| e.value.as_deref())
        .collect();
    assert!(values.contains(&"文件9"), "看得见的行照常编号：{values:?}");
    assert!(
        !values.contains(&"文件10"),
        "滚出可视区的行不编号：{values:?}"
    );
    assert!(
        state
            .elements
            .iter()
            .any(|e| e.title.as_deref() == Some("取消")),
        "列表后面的「取消」读得到：{:?}",
        state.elements
    );
}

#[test]
fn 编号表没读全时_查找结果带上截断原因() {
    // 列表不报看得见的行：300 行全读，80 个节点就到上限，「取消」没读到。
    let service = panel_service(panel_window(300, None), 80);
    let state = read_state(&service);
    assert_eq!(
        state.truncated,
        Some(Truncation::NodeLimit),
        "前提：编号表没读全"
    );

    let found: AppFindResult = result_of(&act(&service, "app.find", json!({ "text": "取消" })));

    assert!(found.elements.is_empty(), "没读到的部分搜不到：{found:?}");
    assert_eq!(
        found.truncated,
        Some(Truncation::NodeLimit),
        "告诉调用方表没读全：{found:?}"
    );
}

#[test]
fn 编号表读全时_查找结果不带截断() {
    let service = panel_service(panel_window(5, None), 3_000);
    let _ = read_state(&service);

    let found: AppFindResult = result_of(&act(&service, "app.find", json!({ "text": "没有这个" })));

    assert!(found.elements.is_empty());
    assert_eq!(found.truncated, None, "{found:?}");
}

#[test]
fn 列表只读看得见的行_读状态写明还有几行滚出可视区没读() {
    let service = panel_service(panel_window(300, Some(10)), 3_000);

    let state = read_state(&service);

    assert_eq!(state.hidden_items, 290, "300 行只读了看得见的 10 行");
}

#[test]
fn 列表全读时_不报滚出可视区的行() {
    let service = panel_service(panel_window(5, None), 3_000);

    let state = read_state(&service);

    assert_eq!(state.hidden_items, 0);
}

#[test]
fn 查找结果也带上滚出可视区没搜的行数() {
    let service = panel_service(panel_window(300, Some(10)), 3_000);
    let _ = read_state(&service);

    let found: AppFindResult = result_of(&act(&service, "app.find", json!({ "text": "文件200" })));

    assert!(found.elements.is_empty(), "滚出可视区的行搜不到：{found:?}");
    assert_eq!(found.hidden_items, 290, "{found:?}");
}

// ---------- 按坐标点击：命中检测返回不在编号表里的隐藏控件 ----------

/// 窗口（屏幕 100,200 起）里只有「取消」按钮（窗口内 600,560 起，74×22）；命中检测返回一个压在它上面的
/// 隐藏弹出按钮，不在窗口树里。
fn covered_cancel() -> (FakeNode, FakeNode, Service<FakeSystem>) {
    let cancel = button("取消").frame(700.0, 760.0, 74.0, 22.0).build();
    let root = window_node().node(cancel.clone()).build();
    let hidden = n("AXPopUpButton")
        .actions(&["AXPress", "AXShowMenu"])
        .frame(500.0, 750.0, 290.0, 22.0)
        .build();
    let system = FakeSystem::new()
        .with_app(app(
            TEXTEDIT,
            "文本编辑",
            TEXTEDIT_PID,
            vec![window(DOC_WINDOW, true, root)],
        ))
        .with_hit_node(hidden.clone());
    (
        cancel,
        hidden,
        Service::new(system, test_limits(), PeerCheck::SameUser),
    )
}

#[test]
fn 命中的隐藏控件不在编号表里_按编号表里那一点的取消点() {
    let (cancel, hidden, service) = covered_cancel();
    let _ = read_state(&service);

    // 「取消」中心：窗口内 (637, 571)。
    let reply = act(
        &service,
        "app.click",
        json!({ "point": { "x": 637.0, "y": 571.0 } }),
    );

    let report: ActionReport = result_of(&reply);
    assert_eq!(
        report.method,
        ActionMethod::HitTest,
        "按坐标点击照旧报命中检测这条路：{reply}"
    );
    assert_eq!(
        cancel.performed_actions(),
        vec!["AXPress"],
        "按下的是「取消」"
    );
    assert!(hidden.performed_actions().is_empty(), "隐藏的弹出按钮不动");
}

#[test]
fn 守卫_那一点编号表里没有元素时_照旧按系统命中的元素处理() {
    let (cancel, _hidden, service) = covered_cancel();
    let _ = read_state(&service);

    // 窗口内 (450, 560)：只在隐藏弹出按钮的范围里，编号表里这一点没有元素。
    let reply = act(
        &service,
        "app.click",
        json!({ "point": { "x": 450.0, "y": 560.0 } }),
    );

    assert_eq!(
        business_code(&reply),
        "menu_presenting",
        "照旧按命中的弹出按钮拒绝：{reply}"
    );
    assert!(cancel.performed_actions().is_empty());
}

#[test]
fn 列表最底下露出半截的行压在取消下面_按画在上面的取消点_不按更深的那一行() {
    // 实机上文件列表最底下的那一行只露出半截，它的框延伸到底部按钮条下面；它在树里比「取消」深、但排在前面
    // （先画），按「最深」挑会挑中它。先序遍历里靠后的画在上面，应当挑「取消」。
    let row = n("AXTextField")
        .value("露出半截的文件")
        .actions(&["AXOpen"])
        .frame(650.0, 750.0, 200.0, 40.0)
        .build();
    let cancel = button("取消").frame(700.0, 760.0, 74.0, 22.0).build();
    let root = window_node()
        // 外层容器与实机一样会编号（分栏视图带说明、滚动区域能滚），文本框的层级比「取消」深。
        .child(
            n("AXBrowser").description("分栏视图").child(
                n("AXScrollArea").actions(&["AXScrollDownByPage"]).child(
                    n("AXList")
                        .description("文件")
                        .child(n("AXGroup").node(row.clone())),
                ),
            ),
        )
        .node(cancel.clone())
        .build();
    let hidden = n("AXPopUpButton")
        .actions(&["AXPress", "AXShowMenu"])
        .frame(500.0, 750.0, 290.0, 22.0)
        .build();
    let system = FakeSystem::new()
        .with_app(app(
            TEXTEDIT,
            "文本编辑",
            TEXTEDIT_PID,
            vec![window(DOC_WINDOW, true, root)],
        ))
        .with_hit_node(hidden.clone());
    let service = Service::new(system, test_limits(), PeerCheck::SameUser);
    let _ = read_state(&service);

    let reply = act(
        &service,
        "app.click",
        json!({ "point": { "x": 637.0, "y": 571.0 } }),
    );

    assert!(reply.get("error").is_none(), "{reply}");
    assert_eq!(
        cancel.performed_actions(),
        vec!["AXPress"],
        "按下的是画在上面的「取消」：{reply}"
    );
    assert!(row.performed_actions().is_empty(), "露出半截的那一行不动");
    assert!(hidden.performed_actions().is_empty());
}
