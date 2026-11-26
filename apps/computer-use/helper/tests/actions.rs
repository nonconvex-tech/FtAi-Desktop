//! 写入动作的语义：每一种动作实际走哪条路（`method`）、动作落到哪个元素上、
//! 动作回报里的值与截断、按坐标命中测试、`restoreWindow`。
//!
//! 拒绝路径在 `refused.rs`，编号失效在 `stale.rs`，等待与确认在 `confirm.rs`。
//! 全部走 `handle_line`，与调用方看到的形状一致；假 AX 树记录「在哪个节点上做了什么」。

mod common;

use common::*;
use cu_helper::service::Service;
use cu_protocol::{ActionMethod, ActionReport, AppStateResult, PeerCheck, Point};
use serde_json::{Value, json};

/// 一个应用、一个窗口、指定根节点的服务。
fn service_of(root: FakeNode) -> Service<FakeSystem> {
    service(FakeSystem::new().with_app(app(
        TEXTEDIT,
        "文本编辑",
        501,
        vec![window(DOC_WINDOW, true, root)],
    )))
}

/// 先读一次编号表：动作要有编号才做得了。
fn state_of(service: &Service<FakeSystem>) -> AppStateResult {
    result_of(&call(
        service,
        "app.state",
        Some(json!({ "bundle_id": TEXTEDIT, "window_id": DOC_WINDOW })),
    ))
}

/// 只有一个编号元素时取它（这些树的窗口下只挂一个元素）。
fn only_index(state: &AppStateResult) -> u32 {
    assert_eq!(
        state.elements.len(),
        1,
        "这棵树应当只有一个编号元素：{:?}",
        state.elements
    );
    state.elements[0].index
}

/// 按角色取编号。树里有滚动条这类子元素时 `only_index` 用不了。
fn index_of_role(state: &AppStateResult, role: &str) -> u32 {
    state
        .elements
        .iter()
        .find(|element| element.role == role)
        .map(|element| element.index)
        .unwrap_or_else(|| panic!("树里没有 {role}：{:?}", state.elements))
}

/// 按编号的动作参数（窗口固定为 `DOC_WINDOW`）。
fn element_params(element: u32) -> Value {
    json!({ "bundle_id": TEXTEDIT, "window_id": DOC_WINDOW, "element": element })
}

fn report(reply: &Value) -> ActionReport {
    result_of::<ActionReport>(reply)
}

/// 滚动区域的动作列表。真实系统按方向与一屏/一行给出这些动作名，
/// 全列出来，服务层选哪个都能落到这个元素上。
const SCROLL_ACTIONS: [&str; 8] = [
    "AXScrollUpByPage",
    "AXScrollDownByPage",
    "AXScrollLeftByPage",
    "AXScrollRightByPage",
    "AXScrollUpByLine",
    "AXScrollDownByLine",
    "AXScrollLeftByLine",
    "AXScrollRightByLine",
];

#[test]
fn 点带编号的按钮_对这个元素执行主动作() {
    let save = button("保存").frame(150.0, 260.0, 80.0, 30.0).build();
    let service = service_of(window_node().node(save.clone()).build());
    let index = only_index(&state_of(&service));

    let report = report(&call(&service, "app.click", Some(element_params(index))));
    assert_eq!(report.method, ActionMethod::AxAction);
    assert!(
        report.confirmed,
        "点完还能读到同一个元素、角色没变，核对应当为真：{report:?}"
    );
    assert_eq!(
        save.performed_actions(),
        ["AXPress"],
        "按钮只有 AXPress 这一个动作，点它就是执行它"
    );
}

#[test]
fn 侧栏单元格只有_axopen_也能点_执行的就是_axopen() {
    // 为什么需要这条：访达侧栏的 AXCell 真机上只报 AXOpen，没有 AXPress（实测窗口里
    // 100 个元素只有 9 个带 AXPress，全是工具栏 AXButton 与 AXDisclosureTriangle）。
    // 只认 AXPress 会让侧栏整个点不了，这是行为退化。没有 AXPress 时应当退回动作
    // 列表里第一个不是滚动类的动作。
    let cell = n("AXCell")
        .title("下载")
        .actions(&["AXOpen"])
        .frame(150.0, 260.0, 200.0, 40.0)
        .build();
    let service = service_of(window_node().node(cell.clone()).build());
    let index = only_index(&state_of(&service));

    let reply = call(&service, "app.click", Some(element_params(index)));
    assert!(
        reply.get("error").is_none(),
        "只有 AXOpen 也是能点的元素，不该报不支持：{reply}"
    );
    assert_eq!(
        cell.performed_actions(),
        ["AXOpen"],
        "要执行 AXOpen，既不能拒掉，也不能换成别的动作"
    );
}

#[test]
fn 文件列表行没有_axpress_时按顺序取第一个非滚动动作() {
    // 为什么需要这条：访达文件列表的 AXRow 真机上报的是 AXShowDefaultUI 与
    // AXShowAlternateUI，两个都不是滚动类，也都没有 AXPress。挑哪一个决定点下去
    // 是「打开默认界面」还是「打开备选界面」，所以规则定成「按动作列表顺序取第一个」。
    // 这条锁的是「顺序」这个语义：两个都不是滚动类，取列表里的第一个。
    let row = n("AXRow")
        .actions(&["AXShowDefaultUI", "AXShowAlternateUI"])
        .frame(150.0, 260.0, 600.0, 24.0)
        .build();
    let service = service_of(window_node().node(row.clone()).build());
    let index = only_index(&state_of(&service));

    let reply = call(&service, "app.click", Some(element_params(index)));
    assert!(
        reply.get("error").is_none(),
        "没有 AXPress 但动作列表里有非滚动动作，不该报不支持：{reply}"
    );
    assert_eq!(
        row.performed_actions(),
        ["AXShowDefaultUI"],
        "两个都是非滚动动作，要取列表里的第一个，不是第二个、也不是随便挑"
    );
}

#[test]
fn axpress_仍然优先_即使它排在动作列表后面() {
    // 为什么需要这条：堵「实现图省事直接取第一个非滚动动作、把 AXPress 优先这条丢了」。
    // 真机上同一个元素可能两个动作都有，点一下的语义始终是「按一下」（AXPress）；
    // 按列表顺序取到 AXOpen 就是把单击变成了另一件事。
    let cell = n("AXCell")
        .title("文稿")
        .actions(&["AXOpen", "AXPress"])
        .frame(150.0, 260.0, 200.0, 40.0)
        .build();
    let service = service_of(window_node().node(cell.clone()).build());
    let index = only_index(&state_of(&service));

    let reply = call(&service, "app.click", Some(element_params(index)));
    assert!(reply.get("error").is_none(), "有 AXPress 就能点：{reply}");
    assert_eq!(
        cell.performed_actions(),
        ["AXPress"],
        "AXPress 优先，不许按动作列表顺序取排在前面的 AXOpen"
    );
}

#[test]
fn 逐行滚动排在前面时跳过_执行后面的_axopen() {
    // 为什么需要这条：访达没报过 AXScroll*ByLine，但它的语义与 ByPage 完全一样——都是「滚」，
    // 不是「点」。如果排除名单只列了分页滚动，这里就会选中 AXScrollDownByLine，把一次单击
    // 变成往下滚一行，模型还以为点成功了。这条锁的是「跳过而不是报错」：元素后面还有
    // AXOpen 这类可点的动作时，应当跳过滚动那个、去执行它，不能因为排在前面的动作被排除
    // 就整条报不支持。
    let cell = n("AXCell")
        .title("下载")
        .actions(&["AXScrollDownByLine", "AXOpen"])
        .frame(150.0, 260.0, 200.0, 40.0)
        .build();
    let service = service_of(window_node().node(cell.clone()).build());
    let index = only_index(&state_of(&service));

    let reply = call(&service, "app.click", Some(element_params(index)));
    assert!(
        reply.get("error").is_none(),
        "跳过逐行滚动之后还有 AXOpen 可点，不该报不支持：{reply}"
    );
    assert_eq!(
        cell.performed_actions(),
        ["AXOpen"],
        "逐行滚动要被跳过、一次都不许执行；要执行的恰好是后面的 AXOpen"
    );
}

#[test]
fn 点击后元素消失_核对为假但方法成功() {
    // 点「删除」会把界面换掉：动作做了，但事后读不到目标元素。
    let save = button("删除")
        .frame(150.0, 260.0, 80.0, 30.0)
        .invalidates_on_action()
        .build();
    let service = service_of(window_node().node(save.clone()).build());
    let index = only_index(&state_of(&service));

    let reply = call(&service, "app.click", Some(element_params(index)));
    assert!(
        reply.get("error").is_none(),
        "动作已经做了，事后读不到元素不是错误：{reply}"
    );
    let report = report(&reply);
    assert!(
        !report.confirmed,
        "事后读不到目标元素，核对应当为假：{report:?}"
    );
    assert_eq!(save.performed_actions(), ["AXPress"]);
    assert!(report.value_after.is_none(), "读不到就没有值");
}

#[test]
fn perform_action_执行动作列表里指定的那一项() {
    let more = n("AXButton")
        .title("更多")
        .actions(&["AXPress", "AXShowMenu"])
        .frame(150.0, 260.0, 80.0, 30.0)
        .build();
    let service = service_of(window_node().node(more.clone()).build());
    let index = only_index(&state_of(&service));

    let reply = call(
        &service,
        "app.performAction",
        Some(json!({
            "bundle_id": TEXTEDIT, "window_id": DOC_WINDOW,
            "element": index, "action": "AXShowMenu"
        })),
    );
    let report = report(&reply);
    assert_eq!(report.method, ActionMethod::AxAction);
    assert!(
        report.confirmed,
        "动作之后元素还在、角色没变，核对应当为真：{report:?}"
    );
    assert_eq!(
        more.performed_actions(),
        ["AXShowMenu"],
        "要执行指定的那一项，不是列表里的第一项"
    );
}

#[test]
fn 给空文本框写值_回报值并核对为真() {
    let field = n("AXTextField")
        .settable()
        .frame(150.0, 260.0, 200.0, 30.0)
        .build();
    let service = service_of(window_node().node(field.clone()).build());
    let index = only_index(&state_of(&service));

    // 元素本来没有内容，不需要 allow_replace。
    let reply = call(
        &service,
        "app.setValue",
        Some(json!({
            "bundle_id": TEXTEDIT, "window_id": DOC_WINDOW,
            "element": index, "value": "新内容"
        })),
    );
    let report = report(&reply);
    assert_eq!(report.method, ActionMethod::AxValue);
    assert!(report.confirmed, "值确实写进去了，核对应当为真：{report:?}");
    assert_eq!(report.value_after.as_deref(), Some("新内容"));
    assert_eq!(field.written_values(), ["新内容"]);
}

#[test]
fn 写值回报里的值截到_200_字_写进去的是全文() {
    let field = n("AXTextField").settable().build();
    let service = service_of(window_node().node(field.clone()).build());
    let index = only_index(&state_of(&service));
    // 第 201 个字起放一个不会出现在前 200 个字里的标记。
    let value = format!("{}{}", "甲".repeat(200), "乙".repeat(100));

    let reply = call(
        &service,
        "app.setValue",
        Some(json!({
            "bundle_id": TEXTEDIT, "window_id": DOC_WINDOW,
            "element": index, "value": value
        })),
    );
    let report = report(&reply);
    assert!(report.confirmed, "值确实写进去了，核对应当为真：{report:?}");
    let value_after = report.value_after.expect("写进去了就该回读到值");
    let kept: String = value_after.chars().take(200).collect();
    assert_eq!(kept, "甲".repeat(200), "前 200 个字要原样保留");
    assert!(
        value_after.chars().count() <= 201,
        "只允许多一个省略标记，实际 {} 个字",
        value_after.chars().count()
    );
    assert!(
        !value_after.contains('乙'),
        "第 201 个字起不能出现：{value_after}"
    );
    // 截断只发生在回报里；写进元素的是全文。
    assert_eq!(field.written_values(), [value]);
}

#[test]
fn 打字先写选中文字() {
    let field = n("AXTextField")
        // 读不到值的目标直接短抢前台，这里要的是读得到值的空文本框（真机上读到的是空串）。
        .value("")
        .settable()
        .focused()
        .frame(150.0, 260.0, 200.0, 30.0)
        .build();
    let service = service_of(window_node().node(field.clone()).build());
    let index = only_index(&state_of(&service));

    let reply = call(
        &service,
        "app.typeText",
        Some(json!({
            "bundle_id": TEXTEDIT, "window_id": DOC_WINDOW,
            "element": index, "text": "你好"
        })),
    );
    let report = report(&reply);
    assert_eq!(report.method, ActionMethod::AxSelectedText);
    assert!(report.confirmed, "文字写进去了，核对应当为真：{report:?}");
    assert_eq!(report.value_after.as_deref(), Some("你好"));
    assert_eq!(field.written_selected_texts(), ["你好"]);
    assert!(
        field.written_values().is_empty(),
        "首选路径成了就不该退到写值"
    );
}

#[test]
fn 打字不给元素时写到焦点元素() {
    let field = n("AXTextField")
        // 读不到值的目标直接短抢前台，这里要的是读得到值的空文本框（真机上读到的是空串）。
        .value("")
        .settable()
        .focused()
        .frame(150.0, 260.0, 200.0, 30.0)
        .build();
    let service = service_of(window_node().node(field.clone()).build());
    let _ = state_of(&service);

    let reply = call(
        &service,
        "app.typeText",
        Some(json!({
            "bundle_id": TEXTEDIT, "window_id": DOC_WINDOW, "text": "新内容"
        })),
    );
    let report = report(&reply);
    assert_eq!(report.method, ActionMethod::AxSelectedText);
    assert!(
        report.confirmed,
        "写进去的值与回读一致，核对应当为真：{report:?}"
    );
    assert_eq!(
        field.written_selected_texts(),
        ["新内容"],
        "没给编号就用当前焦点元素"
    );
}

#[test]
fn 守卫_只有滚动动作没有滚动条_不调动作直接走后台滚轮() {
    // 真机上 AX 滚动动作会假失败（回 -25205 而内容动了一点），副作用还会把滚动条值重置成
    // 0。所以不再调用它：没有滚动条就退到后台滚轮（以前报 needs_foreground），
    // 而且动作一次都不许调用。
    let area = n("AXScrollArea")
        .actions(&SCROLL_ACTIONS)
        .frame(150.0, 260.0, 400.0, 300.0)
        .build();
    let service = service_of(window_node().node(area.clone()).build());
    let index = only_index(&state_of(&service));

    let reply = call(
        &service,
        "app.scroll",
        Some(json!({
            "bundle_id": TEXTEDIT, "window_id": DOC_WINDOW,
            "element": index, "direction": "down"
        })),
    );
    assert_eq!(reply["result"]["method"], "raw_event", "{reply}");
    assert_eq!(
        area.performed_actions(),
        Vec::<String>::new(),
        "没有滚动条也不许退回 AX 滚动动作：{:?}",
        area.performed_actions()
    );
}

#[test]
fn 滚动到边界返回没变化_不是错误() {
    // 已经滚到底：条值在 1.0，再往下写还是 1.0。不写、不算错、核对为假。
    let bar = n("AXScrollBar")
        .subrole("AXVerticalScrollBar")
        .value("1.0")
        .settable()
        .frame(150.0, 260.0, 20.0, 300.0)
        .build();
    let area = n("AXScrollArea")
        .actions(&SCROLL_ACTIONS)
        .frame(150.0, 260.0, 400.0, 300.0)
        .node(bar.clone())
        .build();
    let service = service_of(window_node().node(area).build());
    let index = index_of_role(&state_of(&service), "AXScrollArea");

    let reply = call(
        &service,
        "app.scroll",
        Some(json!({
            "bundle_id": TEXTEDIT, "window_id": DOC_WINDOW,
            "element": index, "direction": "down"
        })),
    );
    assert!(
        reply.get("error").is_none(),
        "滚到边界不是错误，照常成功返回：{reply}"
    );
    let report = report(&reply);
    assert!(!report.confirmed, "什么都没动，核对应当为假：{report:?}");
    assert!(
        bar.written_numbers().is_empty(),
        "已经到底，不该再写同一个位置：{:?}",
        bar.written_numbers()
    );
}

#[test]
fn 守卫_条值差一点到一_也按到边界处理不写() {
    // 每步加 0.1 用浮点累加，滚到第十步拿到的不是 1 而是 0.9999999999999999。
    // 若按精确相等判「是不是已经在边界」，这个值会被当成「还能再滚」：写进去 1.0，
    // 回读确实变成 "1"，于是判成「动了」——可内容早就在底部。模型收到 confirmed: true，
    // 会以为还能往下翻。真机上访达实测踩到过这一条。
    let bar = n("AXScrollBar")
        .subrole("AXVerticalScrollBar")
        .value("0.9999999999999999")
        .settable()
        .frame(150.0, 260.0, 20.0, 300.0)
        .build();
    let area = n("AXScrollArea")
        .actions(&SCROLL_ACTIONS)
        .frame(150.0, 260.0, 400.0, 300.0)
        .node(bar.clone())
        .build();
    let service = service_of(window_node().node(area).build());
    let index = index_of_role(&state_of(&service), "AXScrollArea");

    let reply = call(
        &service,
        "app.scroll",
        Some(json!({
            "bundle_id": TEXTEDIT, "window_id": DOC_WINDOW,
            "element": index, "direction": "down"
        })),
    );
    let report = report(&reply);
    assert!(
        !report.confirmed,
        "只差浮点误差也算到边界，核对应当为假：{report:?}"
    );
    assert!(
        bar.written_numbers().is_empty(),
        "已经到底，一个位置都不许写：{:?}",
        bar.written_numbers()
    );
}

#[test]
fn 滚动回报里的值就是回读到的滚动条值() {
    // 写条之后回读到的条值原样带回，模型据此判断滚了多少。
    let bar = n("AXScrollBar")
        .subrole("AXVerticalScrollBar")
        .value("0.2")
        .settable()
        .frame(150.0, 260.0, 20.0, 300.0)
        .build();
    let area = n("AXScrollArea")
        .actions(&SCROLL_ACTIONS)
        .frame(150.0, 260.0, 400.0, 300.0)
        .node(bar.clone())
        .build();
    let service = service_of(window_node().node(area).build());
    let index = index_of_role(&state_of(&service), "AXScrollArea");

    let report = report(&call(
        &service,
        "app.scroll",
        Some(json!({
            "bundle_id": TEXTEDIT, "window_id": DOC_WINDOW,
            "element": index, "direction": "down"
        })),
    ));
    let written = bar.written_numbers();
    let last = written.last().unwrap_or_else(|| {
        panic!("应当写一次滚动条位置，实际一次都没写：{written:?}");
    });
    assert!(
        report.value_after.as_deref().is_some_and(|value| value
            .trim()
            .parse::<f64>()
            .is_ok_and(|value| value == *last)),
        "回报里的值要是回读到的条值 {last}：{report:?}"
    );
}

#[test]
fn 滚动条的值读不成数字_按没有滚动条处理() {
    // 没有起点就不知道该往哪儿写，当这根条不存在，退到后台滚轮（以前报 needs_foreground）。
    let bar = n("AXScrollBar")
        .subrole("AXVerticalScrollBar")
        .value("未知")
        .settable()
        .frame(150.0, 260.0, 20.0, 300.0)
        .build();
    let area = n("AXScrollArea")
        .actions(&SCROLL_ACTIONS)
        .frame(150.0, 260.0, 400.0, 300.0)
        .node(bar.clone())
        .build();
    let service = service_of(window_node().node(area).build());
    let index = index_of_role(&state_of(&service), "AXScrollArea");

    let reply = call(
        &service,
        "app.scroll",
        Some(json!({
            "bundle_id": TEXTEDIT, "window_id": DOC_WINDOW,
            "element": index, "direction": "down"
        })),
    );
    assert_eq!(reply["result"]["method"], "raw_event", "{reply}");
    assert!(
        bar.written_numbers().is_empty(),
        "读不出起点就不许瞎写：{:?}",
        bar.written_numbers()
    );
}

#[test]
fn 守卫_滚动条的值超出_0_到_1_按没有滚动条处理() {
    // 有的滚动条把 AXValue 报成文档单位（如 "5000"），有的直接报 "NaN"：这两个都能解析成
    // 数字，但都不是 0～1 的位置。这样的条不可信，当它不存在，退到后台滚轮，
    // 而且一次都不许写（按文档单位算出来的位置会滚到天涯海角）。
    for raw in ["5000", "NaN"] {
        let bar = n("AXScrollBar")
            .subrole("AXVerticalScrollBar")
            .value(raw)
            .settable()
            .frame(150.0, 260.0, 20.0, 300.0)
            .build();
        let area = n("AXScrollArea")
            .actions(&SCROLL_ACTIONS)
            .frame(150.0, 260.0, 400.0, 300.0)
            .node(bar.clone())
            .build();
        let service = service_of(window_node().node(area).build());
        let index = index_of_role(&state_of(&service), "AXScrollArea");

        let reply = call(
            &service,
            "app.scroll",
            Some(json!({
                "bundle_id": TEXTEDIT, "window_id": DOC_WINDOW,
                "element": index, "direction": "down"
            })),
        );
        assert_eq!(
            reply["result"]["method"], "raw_event",
            "条值是 {raw}，超出 0～1 就按没有滚动条处理：{reply}"
        );
        assert!(
            bar.written_numbers().is_empty(),
            "条值是 {raw}，一个位置都不许写：{:?}",
            bar.written_numbers()
        );
    }
}

#[test]
fn 滚动不给元素报_32602() {
    // element 是必填项：真机的访达窗口有两个可滚区域（左侧边栏、右侧文件列表），
    // 服务层自己挑会挑中侧边栏，文件列表一动不动却每次都报成功。所以不再替调用方猜，
    // 缺 element 在参数解析这一步就拒掉——哪怕树里有一个明确能滚的区域也一样。
    let bar = n("AXScrollBar")
        .subrole("AXVerticalScrollBar")
        .value("0.2")
        .settable()
        .frame(150.0, 260.0, 20.0, 300.0)
        .build();
    let area = n("AXScrollArea")
        .actions(&SCROLL_ACTIONS)
        .frame(150.0, 260.0, 400.0, 300.0)
        .node(bar)
        .build();
    let service = service_of(window_node().node(area).build());

    let reply = call(
        &service,
        "app.scroll",
        Some(json!({
            "bundle_id": TEXTEDIT, "window_id": DOC_WINDOW, "direction": "down"
        })),
    );
    assert_eq!(rpc_code(&reply), -32602, "缺必填字段是参数错误：{reply}");
    assert!(
        reply["error"]["message"]
            .as_str()
            .is_some_and(|message| message.contains("element")),
        "错误信息要点明缺的是 element：{reply}"
    );
}

#[test]
fn 守卫_amount_超过上限报_32602_且一次都不写滚动条() {
    // 为什么需要这条：amount 是步数，上限是 MAX_SCROLL_STEPS = 10。静默截断会让调用方
    // 以为「滚了 100 步」就真滚了 100 步，实际只滚 10 步、却按成功返回，模型据此判断
    // 已经翻过的内容全是错的。参数越界要在解析这一步就说出来，且不许动到界面。
    let bar = n("AXScrollBar")
        .subrole("AXVerticalScrollBar")
        .value("0.2")
        .settable()
        .frame(150.0, 260.0, 20.0, 300.0)
        .build();
    let area = n("AXScrollArea")
        .actions(&SCROLL_ACTIONS)
        .frame(150.0, 260.0, 400.0, 300.0)
        .node(bar.clone())
        .build();
    let service = service_of(window_node().node(area).build());
    let index = index_of_role(&state_of(&service), "AXScrollArea");

    let reply = call(
        &service,
        "app.scroll",
        Some(json!({
            "bundle_id": TEXTEDIT, "window_id": DOC_WINDOW,
            "element": index, "direction": "down", "amount": 100
        })),
    );
    assert_eq!(rpc_code(&reply), -32602, "超过上限是参数错误：{reply}");
    assert!(
        bar.written_numbers().is_empty(),
        "参数被拒绝就不许写滚动条：{:?}",
        bar.written_numbers()
    );
}

#[test]
fn 守卫_指定的元素不能滚_报_element_not_actionable_且什么都不做() {
    // 调用方选错了对象：按钮既没有滚动动作、下面也没有滚动条。后台滚轮按坐标投过去会改到
    // 别的东西，所以如实报 element_not_actionable（以前报 needs_foreground），不许在
    // 按钮上执行 AX 动作、也不许往它身上写任何值，更不能报成功。
    let save = button("保存").frame(150.0, 260.0, 80.0, 30.0).build();
    let service = service_of(window_node().node(save.clone()).build());
    let index = only_index(&state_of(&service));

    let reply = call(
        &service,
        "app.scroll",
        Some(json!({
            "bundle_id": TEXTEDIT, "window_id": DOC_WINDOW,
            "element": index, "direction": "down"
        })),
    );
    assert_eq!(
        business_code(&reply),
        "element_not_actionable",
        "元素滚不了要如实报，不许假装成功：{reply}"
    );
    assert!(
        save.performed_actions().is_empty(),
        "滚动不该在按钮上执行任何 AX 动作：{:?}",
        save.performed_actions()
    );
    assert!(
        save.written_values().is_empty(),
        "按钮不是滚动条，不该被写 AXValue：{:?}",
        save.written_values()
    );
    assert!(
        save.written_numbers().is_empty(),
        "滚动条的数值位置一次都不许写：{:?}",
        save.written_numbers()
    );
}

#[test]
fn 按坐标点中按钮里的文字_动作落在按钮上() {
    // 窗口在屏幕 (100, 200)。分组盖住窗口中间一块，按钮在分组里、文字又在按钮里：
    // 点分组中心实际命中的是最深的那层文字，动作要上提到最近的按钮上。
    let label = n("AXStaticText")
        .value("保存")
        .frame(250.0, 335.0, 100.0, 30.0)
        .build();
    let ok = button("保存按钮")
        .frame(250.0, 335.0, 100.0, 30.0)
        .node(label)
        .build();
    let group = n("AXGroup")
        .title("分组")
        .frame(100.0, 200.0, 400.0, 300.0)
        .node(ok.clone())
        .build();

    let system = FakeSystem::new().with_app(app(
        TEXTEDIT,
        "文本编辑",
        501,
        vec![window(DOC_WINDOW, true, window_node().node(group).build())],
    ));
    let hit_point = system.last_hit_point.clone();
    let service = Service::new(system, test_limits(), PeerCheck::SameUser);
    let _ = state_of(&service);

    // 分组中心在屏幕 (300, 350)；调用方给的是窗口内的点，所以要减掉窗口原点 (100, 200)。
    let reply = call(
        &service,
        "app.click",
        Some(json!({
            "bundle_id": TEXTEDIT, "window_id": DOC_WINDOW,
            "point": { "x": 200.0, "y": 150.0 }
        })),
    );
    let report = report(&reply);
    assert_eq!(report.method, ActionMethod::HitTest);
    assert!(
        report.confirmed,
        "命中并执行之后元素还在，核对应当为真：{report:?}"
    );
    assert_eq!(
        ok.performed_actions(),
        ["AXPress"],
        "命中的是按钮里的文字，动作要落在按钮上"
    );
    assert_eq!(
        *hit_point.lock().unwrap(),
        Some(Point { x: 300.0, y: 350.0 }),
        "命中测试问系统的是屏幕坐标，不是窗口内的点"
    );
}

#[test]
fn 按坐标点在窗口空白处_退到后台原始点击() {
    // 窗口里只有一个角落里的小按钮；点在窗口中间的空白处，命中的是窗口自己。
    // 命中处没有可用的 AX 动作就后台带 Cmd 点（以前报 element_not_actionable）。
    let save = button("保存").frame(120.0, 220.0, 60.0, 30.0).build();
    let service = service_of(window_node().node(save).build());
    let _ = state_of(&service);

    let reply = call(
        &service,
        "app.click",
        Some(json!({
            "bundle_id": TEXTEDIT, "window_id": DOC_WINDOW,
            "point": { "x": 400.0, "y": 300.0 }
        })),
    );
    assert_eq!(reply["result"]["method"], "raw_event", "{reply}");
}

#[test]
fn 坐标落在窗口外_报_element_not_actionable_且不去做命中测试() {
    // 为什么需要这条：窗口在屏幕 (100, 200) 到 (900, 800)；这个点换算后远在窗口外面。
    // 窗口外的点不该拿去问系统：命中测试是按屏幕坐标扫的，问到别的窗口里的元素上，
    // 就会点了本窗口根本没显示的东西。坐标先按窗口范围判掉，连命中测试都不发。
    let save = button("保存").frame(120.0, 220.0, 60.0, 30.0).build();
    let system = FakeSystem::new().with_app(app(
        TEXTEDIT,
        "文本编辑",
        501,
        vec![window(DOC_WINDOW, true, window_node().node(save).build())],
    ));
    let hit_point = system.last_hit_point.clone();
    let service = Service::new(system, test_limits(), PeerCheck::SameUser);
    let _ = state_of(&service);

    let reply = call(
        &service,
        "app.click",
        Some(json!({
            "bundle_id": TEXTEDIT, "window_id": DOC_WINDOW,
            "point": { "x": 2000.0, "y": 2000.0 }
        })),
    );
    assert_eq!(business_code(&reply), "element_not_actionable", "{reply}");
    assert_eq!(
        *hit_point.lock().unwrap(),
        None,
        "窗口外的点不该问系统，命中测试一次都不许发"
    );
}

#[test]
fn 点没给元素也没给坐标回_32602() {
    let service = service_of(window_node().node(button("保存").build()).build());
    let reply = call(
        &service,
        "app.click",
        Some(json!({ "bundle_id": TEXTEDIT, "window_id": DOC_WINDOW })),
    );
    assert_eq!(rpc_code(&reply), -32602, "{reply}");
}

#[test]
fn 点同时给了元素与坐标回_32602() {
    // 两条路只能走一条：都给了就是调用方没说清楚要干什么。
    let service = service_of(window_node().node(button("保存").build()).build());
    let reply = call(
        &service,
        "app.click",
        Some(json!({
            "bundle_id": TEXTEDIT, "window_id": DOC_WINDOW,
            "element": 1, "point": { "x": 10.0, "y": 20.0 }
        })),
    );
    assert_eq!(rpc_code(&reply), -32602, "{reply}");
}

#[test]
fn restore_window_取消最小化且不需要先读编号表() {
    let mut textedit = textedit();
    textedit.windows[0].info.minimized = true;
    let system = FakeSystem::new().with_app(textedit);
    let restored = system.restored_windows.clone();
    let service = Service::new(system, test_limits(), PeerCheck::SameUser);

    let reply = call(
        &service,
        "app.restoreWindow",
        Some(json!({ "bundle_id": TEXTEDIT, "window_id": DOC_WINDOW })),
    );
    assert!(reply.get("error").is_none(), "应当成功：{reply}");
    assert_eq!(reply["result"], json!({}), "这个方法没有返回体");
    assert_eq!(*restored.lock().unwrap(), [DOC_WINDOW]);
}

#[test]
fn restore_window_窗口不存在报_window_unavailable() {
    let system = FakeSystem::new().with_app(textedit());
    let restored = system.restored_windows.clone();
    let service = Service::new(system, test_limits(), PeerCheck::SameUser);

    let reply = call(
        &service,
        "app.restoreWindow",
        Some(json!({ "bundle_id": TEXTEDIT, "window_id": 99 })),
    );
    assert_eq!(business_code(&reply), "window_unavailable", "{reply}");
    assert!(
        restored.lock().unwrap().is_empty(),
        "不存在的窗口什么都没做"
    );
}
