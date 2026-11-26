//! 两个缺陷（插入点落错、Chromium 列不出窗口）。
//!
//! 坐标约定同 `reverify_fixes.rs`：
//! 主窗口在屏幕 (100, 200) 起，800 × 600；`app.click` 收窗口内坐标，测试里在调用处换算。

mod common;

use common::*;
use cu_helper::system::{System, TextRange};
use serde_json::json;

fn range(location: usize) -> TextRange {
    TextRange {
        location,
        length: 0,
    }
}

/// 点一下文本框里的一点（窗口内坐标），返回回复。
fn click_point(
    service: &cu_helper::service::Service<FakeSystem>,
    x: f64,
    y: f64,
) -> serde_json::Value {
    let _ = read_state(service);
    act(service, "app.click", json!({ "point": { "x": x, "y": y } }))
}

/// 多行文本框：屏幕 (150, 260) 起 400 × 120，字宽 10、行高 20、行间再空 10（每行步进 30）。
fn multiline(value: &str) -> NodeBuilder {
    n("AXTextArea")
        .value(value)
        .focused()
        .settable()
        .frame(150.0, 260.0, 400.0, 120.0)
        .text_lines(10.0, 20.0, 10.0)
        .caret(0)
}

// ---------- 回归：点在文字内部 -------------------------------------------------

#[test]
fn 点在本行文字内部_零宽矩形不可用时_插入点仍是点到的字() {
    // 真机的零宽 `AXBoundsForRange` 拿不到行高：旧实现的第一道判断失效、
    // 退到二分，落到本行末尾。点第一行第二个字（屏幕 165, 270），应当就是 1 而不是 3。
    let field = multiline("第一行\n第二行\n第三行")
        .zero_width_bounds_unusable()
        .build();
    let system = textedit_behind_notes(window_node().node(field.clone()).build());
    let service = common::service(system);

    let reply = click_point(&service, 65.0, 70.0);

    assert_eq!(wire(&reply)["method"], "ax_caret", "{reply}");
    assert_eq!(
        field.selection_now(),
        Some(range(1)),
        "插入点要在点到的字上，不是本行末尾"
    );
}

#[test]
fn 点在字与字之间的空隙_插入点取右边的字() {
    // 字宽 10、字间再空 4：第一个字占 0～10，第二个 14～24，第三个 28～38。
    // 点在 26（第二、三个字之间的空隙），右边是第三个字（序号 2）。
    let field = n("AXTextArea")
        .value("abcdef")
        .focused()
        .settable()
        .frame(150.0, 260.0, 400.0, 120.0)
        .text_lines_spaced(10.0, 20.0, 0.0, 4.0)
        .zero_width_bounds_unusable()
        .caret(0)
        .build();
    let system = textedit_behind_notes(window_node().node(field.clone()).build());
    let service = common::service(system);

    // 屏幕 (176, 270) → 窗口内 (76, 70)：距文字左边 26 点。
    let reply = click_point(&service, 76.0, 70.0);

    assert_eq!(wire(&reply)["method"], "ax_caret", "{reply}");
    assert_eq!(field.selection_now(), Some(range(2)), "取空隙右边的字");
}

#[test]
fn 点在两行之间的行距空白_插入点放到上一行末尾() {
    // 屏幕 (200, 285)：第一、二行之间的空白。上一行 3 个字，行末插入点是 3。
    let field = multiline("abc\ndef").build();
    let system = textedit_behind_notes(window_node().node(field.clone()).build());
    let service = common::service(system);

    let reply = click_point(&service, 100.0, 85.0);

    assert_eq!(wire(&reply)["method"], "ax_caret", "{reply}");
    assert_eq!(field.selection_now(), Some(range(3)), "上一行末尾");
}

#[test]
fn 点在某行右侧的空白_插入点在本行末尾() {
    // 屏幕 (400, 300)：第二行（"def"，到 x = 180 为止）右侧、同一行的空白。
    let field = multiline("abc\ndef").build();
    let system = textedit_behind_notes(window_node().node(field.clone()).build());
    let service = common::service(system);

    let reply = click_point(&service, 300.0, 100.0);

    assert_eq!(wire(&reply)["method"], "ax_caret", "{reply}");
    assert_eq!(field.selection_now(), Some(range(7)), "第二行末尾");
}

#[test]
fn 点在最后一行下面_插入点放到文本末尾() {
    // 屏幕 (200, 375)：第三行下面的空白。
    let field = multiline("第一行\n第二行\n第三行").build();
    let system = textedit_behind_notes(window_node().node(field.clone()).build());
    let service = common::service(system);

    let reply = click_point(&service, 100.0, 175.0);

    assert_eq!(wire(&reply)["method"], "ax_caret", "{reply}");
    assert_eq!(field.selection_now(), Some(range(11)), "文本末尾");
}

#[test]
fn 空文本框点一下_插入点在开头且不报错() {
    let field = n("AXTextArea")
        .value("")
        .focused()
        .settable()
        .frame(150.0, 260.0, 400.0, 120.0)
        .text_lines(10.0, 20.0, 10.0)
        .zero_width_bounds_unusable()
        .caret(0)
        .build();
    let system = textedit_behind_notes(window_node().node(field.clone()).build());
    let service = common::service(system);

    let reply = click_point(&service, 100.0, 70.0);

    assert_eq!(wire(&reply)["method"], "ax_caret", "{reply}");
    assert_eq!(field.selection_now(), Some(range(0)), "开头，不报错");
}

#[test]
fn 文本以换行结尾_点在结尾空行_插入点是文本末尾() {
    // "abc\ndef\n" 共 8 个 UTF-16 码元，最后一行是空行（第三行）。
    // 真机在结尾空行里 `AXRangeForPosition` 答的是换行前一个位置（7）；按位置落下去就会
    // 把字插在换行前面。点在空行内（屏幕 200, 335）应当落到文本末尾 8。
    let field = multiline("abc\ndef\n")
        .newline_belongs_to_next_line()
        .char_index_override(7)
        .build();
    let system = textedit_behind_notes(window_node().node(field.clone()).build());
    let service = common::service(system);

    let reply = click_point(&service, 100.0, 135.0);

    assert_eq!(wire(&reply)["method"], "ax_caret", "{reply}");
    assert_eq!(field.selection_now(), Some(range(8)), "文本末尾，不是 7");
}

#[test]
fn 别的应用在行间空白答下一行的字时_不选错行() {
    // 点在行距空白里，`AXRangeForPosition` 答的是下一行第一个字（4）。旧实现把
    // 「点在那一行的上方」也当成可信，直接把插入点放到下一行开头；应当是上一行末尾 3。
    let field = multiline("abc\ndef").char_index_override(4).build();
    let system = textedit_behind_notes(window_node().node(field.clone()).build());
    let service = common::service(system);

    let reply = click_point(&service, 100.0, 85.0);

    assert_eq!(wire(&reply)["method"], "ax_caret", "{reply}");
    assert_eq!(
        field.selection_now(),
        Some(range(3)),
        "上一行末尾，不是下一行开头"
    );
}

#[test]
fn 快照之后内容变长_插入点按实时内容算() {
    // 走元素编号这条路：`info` 是 `.state` 快照里的那一份（值是 "abc"，长度 3），
    // 而 `char_index_at` 是实时的（内容已经变成 10 个字，答 10）。
    // 若拿快照里的长度去夹，插入点会被夹到 3；应当按实时内容（10）算。
    let field = n("AXTextArea")
        .value("abc")
        .focused()
        .settable()
        .frame(150.0, 260.0, 400.0, 120.0)
        .chars_every(10.0)
        .text_extent(150.0, 260.0, 400.0, 120.0)
        .caret(0)
        .build();
    let system = textedit_behind_notes(window_node().node(field.clone()).build());
    let service = common::service(system);

    let state = read_state(&service);
    let index = index_by_role(&state, "AXTextArea");
    // 快照之后界面上的内容变了（不影响已建好的快照）。
    field.set_value_now("abcdefghij");

    let reply = act(&service, "app.click", json!({ "element": index }));

    assert_eq!(wire(&reply)["method"], "ax_caret", "{reply}");
    assert_eq!(
        field.selection_now(),
        Some(range(9)),
        "按实时的长度换算，不能被快照里的 3 夹住"
    );
}

#[test]
fn 点在行右侧空白_字符矩形是单字时_插入点在本行末尾() {
    // TextEdit 实机：`AXBoundsForRange(location, 1)` 给的是单个字（6.62 × 13 一类），
    // 系统在空白处答 0。旧实现把 0 原样返回；应当是本行的末尾。
    let field = multiline("abc\ndef").char_index_override(0).build();
    let system = textedit_behind_notes(window_node().node(field.clone()).build());
    let service = common::service(system);

    // 第一行右侧的空白（屏幕 400, 270）。
    let reply = click_point(&service, 300.0, 70.0);

    assert_eq!(wire(&reply)["method"], "ax_caret", "{reply}");
    assert_eq!(
        field.selection_now(),
        Some(range(3)),
        "第一行末尾，不是文本开头 0"
    );
}

#[test]
fn 点在第二行右侧空白_字符矩形是单字时_不跳到下一行() {
    // 三行文本，第二行右侧的空白。系统答第二行第一个字（4）；应当是第二行末尾 7，
    // 不是文本末尾 11，也不是跳到下一行的位置。
    let field = multiline("abc\ndef\nghi").char_index_override(4).build();
    let system = textedit_behind_notes(window_node().node(field.clone()).build());
    let service = common::service(system);

    // 第二行右侧的空白（屏幕 400, 300）。
    let reply = click_point(&service, 300.0, 100.0);

    assert_eq!(wire(&reply)["method"], "ax_caret", "{reply}");
    assert_eq!(field.selection_now(), Some(range(7)), "第二行末尾");
}

#[test]
fn 字符矩形延伸到行尾时_仍走点在字上的判断_不按行末处理() {
    // CUCtl 式：`AXBoundsForRange` 给的是整块文字的范围（点落在矩形里），走 `inside-char`。
    // 这条只看「点在矩形里」这个分支不受行末扫描影响：系统按横坐标答第 7 个位置（文本末尾），
    // 夹到最后一个字 6 原样返回；若错误地走了行末扫描，答案会是 7。
    let field = n("AXTextArea")
        .value("abc\ndef")
        .focused()
        .settable()
        .frame(150.0, 260.0, 400.0, 120.0)
        .chars_every(10.0)
        .text_extent(150.0, 260.0, 400.0, 120.0)
        .caret(0)
        .build();
    let system = textedit_behind_notes(window_node().node(field.clone()).build());
    let service = common::service(system);

    // 点在第一行右侧空白，但整块矩形都含住它。
    let reply = click_point(&service, 300.0, 70.0);

    assert_eq!(wire(&reply)["method"], "ax_caret", "{reply}");
    assert_eq!(
        field.selection_now(),
        Some(range(6)),
        "点在矩形里，原样返回换算出的字"
    );
}

// ---------- Chrome 窗口列不出来 ---------------------------------------------------

const CHROME: &str = "com.google.Chrome";
const CHROME_NAME: &str = "Google Chrome";
const CHROME_PID: i32 = 22222;
const CHROME_WINDOW: u32 = 3041;

fn chrome_app() -> FakeApp {
    app(
        CHROME,
        CHROME_NAME,
        CHROME_PID,
        vec![window(CHROME_WINDOW, true, window_node().build())],
    )
}

#[test]
fn chromium_应用第一次列窗口_先做准备再列() {
    let system = FakeSystem::new()
        .with_app(chrome_app())
        .with_chromium(CHROME_PID)
        .chromium_blind_until_prepared();

    let windows = system.windows(CHROME_PID).expect("列窗口");

    assert_eq!(windows.len(), 1, "准备之后要列出窗口：{windows:?}");
    assert_eq!(windows[0].window_id, CHROME_WINDOW);
    assert_eq!(
        *system.window_prepares.lock().unwrap(),
        vec![(CHROME_PID, true)],
        "列窗口之前要为 Chromium 应用做准备"
    );
}

#[test]
fn 窗口列表本来就有内容_一次读就返回_不做准备() {
    // 实测 Chrome 的 AX 树里一直有窗口：先直接读，读到就不准备、不白等 1.5 秒。
    let system = FakeSystem::new()
        .with_app(chrome_app())
        .with_chromium(CHROME_PID);

    let windows = system.windows(CHROME_PID).expect("列窗口");

    assert_eq!(windows.len(), 1);
    assert_eq!(*system.windows_calls.lock().unwrap(), 1, "只读一次");
    assert!(
        system.window_prepares.lock().unwrap().is_empty(),
        "有窗口就不该再做准备工作"
    );
}

#[test]
fn 非_chromium_应用列窗口_不做准备工作() {
    let system = FakeSystem::new().with_app(app(
        "com.apple.Terminal",
        "终端",
        333,
        vec![window(7, true, window_node().build())],
    ));

    let windows = system.windows(333).expect("列窗口");

    assert_eq!(windows.len(), 1);
    assert_eq!(*system.windows_calls.lock().unwrap(), 1, "只读一次");
    assert!(
        system.window_prepares.lock().unwrap().is_empty(),
        "读到窗口就直接返回，不做准备工作"
    );
}

#[test]
fn 第一次读空才准备_准备后重读一次() {
    let system = FakeSystem::new()
        .with_app(chrome_app())
        .with_chromium(CHROME_PID)
        .chromium_blind_until_prepared();

    let windows = system.windows(CHROME_PID).expect("列窗口");

    assert_eq!(windows.len(), 1);
    assert_eq!(
        *system.windows_calls.lock().unwrap(),
        2,
        "第一次空、准备后重读一次"
    );
    assert_eq!(
        *system.window_prepares.lock().unwrap(),
        vec![(CHROME_PID, true)],
        "读到空才做准备"
    );
}

#[test]
fn 第二次列窗口_不重复准备() {
    let system = FakeSystem::new()
        .with_app(chrome_app())
        .with_chromium(CHROME_PID)
        .chromium_blind_until_prepared();

    let first = system.windows(CHROME_PID).expect("第一次列窗口");
    let second = system.windows(CHROME_PID).expect("第二次列窗口");

    assert_eq!(first.len(), 1);
    assert_eq!(second.len(), 1);
    assert_eq!(
        *system.window_prepares.lock().unwrap(),
        vec![(CHROME_PID, true)],
        "第二次直接用缓存，不重复准备"
    );
}
