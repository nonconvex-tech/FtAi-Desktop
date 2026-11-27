//! 画中画：`app.focus` 把应用连同窗口切到前台。
//!
//! 场景「点画中画的画面：那个应用连同那个窗口切到前台」。只给用户点画中画时用，
//! 不开放给模型（不是工具）：用户自己点的，所以不过让路。
//!
//! 手动验收后（C）：切到的必须是这个窗口——返回成功时它确实是应用的主窗口、应用在前台，做不到就回错误码；
//! 用户点卡片引起的前台切换不被上一个动作的善后当成「目标抢了前台」切回去。
//!
//! 假系统里 `AXRaise` 默认只把窗口排到最前、不改主窗口（实机文本编辑在后台时就是这样）；`raising_makes_main()` 模拟
//! raise 之后它成了主窗口。

mod common;

use common::*;
use cu_helper::service::Service;
use serde_json::{Value, json};
use std::time::Duration;

/// 文本编辑此刻的主窗口（读 `app.windows`）。
fn main_window(service: &Service<FakeSystem>) -> Option<u32> {
    let reply = call(
        service,
        "app.windows",
        Some(json!({ "bundle_id": TEXTEDIT })),
    );
    let windows: cu_protocol::AppWindowsResult = result_of(&reply);
    windows
        .windows
        .iter()
        .find(|window| window.main)
        .map(|window| window.window_id)
}

fn focus(service: &Service<FakeSystem>, bundle_id: &str, window_id: u32) -> Value {
    call(
        service,
        "app.focus",
        Some(json!({ "bundle_id": bundle_id, "window_id": window_id })),
    )
}

/// 文本编辑两个窗口：文档窗口（主窗口）与「打开」面板。用户在用备忘录。
fn textedit_with_panel_behind_notes() -> FakeSystem {
    FakeSystem::new()
        .with_app(app(
            TEXTEDIT,
            "文本编辑",
            TEXTEDIT_PID,
            vec![
                window(DOC_WINDOW, true, window_node().build()),
                window(12, false, window_node().build()),
            ],
        ))
        .with_app(notes())
        .with_frontmost(NOTES)
}

#[test]
fn 切到前台_先抬起那个窗口再激活应用() {
    // 返回成功要求它真成了主窗口：这里让 raise 生效（改了夹具，原来用的是默认的不改主窗口）。
    let system = textedit_with_panel_behind_notes().raising_makes_main();
    let events = system.events.clone();
    let front = system.frontmost.clone();
    let service = service(system);

    let reply = focus(&service, TEXTEDIT, 12);

    assert!(reply.get("error").is_none(), "{reply}");
    let events = events.lock().unwrap().clone();
    let raise = events
        .iter()
        .position(|event| *event == raised(12))
        .unwrap_or_else(|| panic!("要抬起点的那个窗口（不是主窗口）：{events:?}"));
    let activate = events
        .iter()
        .position(|event| *event == format!("activate:{TEXTEDIT_PID}"))
        .unwrap_or_else(|| panic!("要激活应用：{events:?}"));
    assert!(
        raise < activate,
        "先 raise 再激活（同短抢前台的组合）：{events:?}"
    );
    assert_eq!(
        FakeSystem::front_now(&front).as_deref(),
        Some(TEXTEDIT),
        "应用到了前台"
    );
    assert_eq!(
        main_window(&service),
        Some(12),
        "切到的就是点的那个窗口：它成了应用的主窗口"
    );
}

#[test]
fn 用户正在操作别的应用也照样切_不让路() {
    // 点画中画是用户自己的动作：不按「用户正在操作」让路。
    let system = textedit_with_panel_behind_notes()
        .with_app_interaction(TEXTEDIT_PID, Duration::ZERO)
        .with_idle(0.0);
    let front = system.frontmost.clone();
    let service = service(system);

    let reply = focus(&service, TEXTEDIT, DOC_WINDOW);

    assert!(reply.get("error").is_none(), "{reply}");
    assert_eq!(FakeSystem::front_now(&front).as_deref(), Some(TEXTEDIT));
}

#[test]
fn 窗口已经关了_报窗口不可用_前台不动() {
    let system = textedit_with_panel_behind_notes();
    let front = system.frontmost.clone();
    let service = service(system);

    let reply = focus(&service, TEXTEDIT, 999);

    assert_eq!(business_code(&reply), "window_unavailable", "{reply}");
    assert_eq!(FakeSystem::front_now(&front).as_deref(), Some(NOTES));
}

#[test]
fn 应用没在运行_报应用不存在() {
    let service = service(textedit_with_panel_behind_notes());

    let reply = focus(&service, "com.example.Missing", 1);

    assert_eq!(business_code(&reply), "app_not_found", "{reply}");
}

// ---------- 手动验收后（C） ----------

#[test]
fn raise_之后那个窗口没成为主窗口_不报成功() {
    // 实机：文本编辑在后台时 AXRaise 把面板排到最前，主窗口却还是文档窗口；之后切到前台的是文档窗口。
    let system = textedit_with_panel_behind_notes();
    let service = service(system);

    let reply = focus(&service, TEXTEDIT, 12);

    assert!(
        reply.get("error").is_some(),
        "切到的不是点的那个窗口，不能报成功：{reply}"
    );
    assert_eq!(main_window(&service), Some(DOC_WINDOW), "前提：主窗口没变");
}

#[test]
fn 上一个动作的善后还在盯着前台_点卡片切前台_不被切回去() {
    // agent 刚在后台点过文本编辑（动作之后 3 秒内善后盯着：目标自己跳到前台就还给备忘录）。
    let system = textedit_with_panel_behind_notes().raising_makes_main();
    let front = system.frontmost.clone();
    let activated = system.activated_pids.clone();
    let service = service(system);
    let _ = read_state(&service);
    let clicked = act(
        &service,
        "app.click",
        json!({ "point": { "x": 100.0, "y": 100.0 } }),
    );
    assert!(
        clicked.get("error").is_none(),
        "前提：后台点击成功：{clicked}"
    );

    // 用户点画中画的卡片，把文本编辑连同面板切到前台。
    let reply = focus(&service, TEXTEDIT, 12);
    assert!(reply.get("error").is_none(), "{reply}");
    assert_eq!(FakeSystem::front_now(&front).as_deref(), Some(TEXTEDIT));

    // 善后每 0.1 秒看一次前台：等它看过几次。
    std::thread::sleep(Duration::from_millis(500));

    assert_eq!(
        FakeSystem::front_now(&front).as_deref(),
        Some(TEXTEDIT),
        "用户点卡片切的前台不被善后切回：{:?}",
        activated.lock().unwrap()
    );
    assert!(
        !activated.lock().unwrap().contains(&NOTES_PID),
        "没有把前台还给备忘录：{:?}",
        activated.lock().unwrap()
    );
}

// ---------- CR 后的修改 ----------

/// 第二个被控应用：预览，一个主窗口。
const PREVIEW: &str = "com.apple.Preview";
const PREVIEW_PID: i32 = 601;
const PREVIEW_WINDOW: u32 = 31;

/// 文本编辑（带面板）与预览都在后台，用户在用备忘录；raise 之后那个窗口成为主窗口。
fn textedit_and_preview_behind_notes() -> FakeSystem {
    textedit_with_panel_behind_notes()
        .with_app(app(
            PREVIEW,
            "预览",
            PREVIEW_PID,
            vec![window(PREVIEW_WINDOW, true, window_node().build())],
        ))
        .raising_makes_main()
}

/// agent 在后台点一下文本编辑：之后 3 秒内它的善后盯着前台。
fn click_textedit_in_background(service: &Service<FakeSystem>) {
    let _ = read_state(service);
    let clicked = act(
        service,
        "app.click",
        json!({ "point": { "x": 100.0, "y": 100.0 } }),
    );
    assert!(
        clicked.get("error").is_none(),
        "前提：后台点击成功：{clicked}"
    );
}

#[test]
fn 刚在应用_b_做完动作_点应用_a_的卡片切前台_所有应用的善后都收手_a_留在前台_b_之后跳上来也不切() {
    // 切前台时各应用的善后全停：B 是文本编辑（agent 刚在后台点过，善后盯着前台），A 是预览（用户点了它的卡片）。
    // 点卡片切前台算用户亲手切的：所有应用的善后都收手，与用户亲手点 A 的窗口时 B 的善后结束盯守一致。
    let system = textedit_and_preview_behind_notes();
    let front = system.frontmost.clone();
    let activated = system.activated_pids.clone();
    let service = service(system);
    click_textedit_in_background(&service);

    let reply = focus(&service, PREVIEW, PREVIEW_WINDOW);
    assert!(reply.get("error").is_none(), "{reply}");
    assert_eq!(FakeSystem::front_now(&front).as_deref(), Some(PREVIEW));

    // B 的善后看到 A 到了前台，也不能把它切回去。善后每 0.1 秒看一次，等它看过几次。
    // 假系统的激活要等下一次读前台才生效（`front_now` 不触发），还没还回去看激活记录：除了切到 A 的那一次，没有别的激活。
    std::thread::sleep(Duration::from_millis(500));
    assert_eq!(
        activated.lock().unwrap().clone(),
        vec![PREVIEW_PID],
        "用户点卡片切到 A，不被 B 的善后切回（没有把前台还给备忘录或别的应用）"
    );
    assert_eq!(FakeSystem::front_now(&front).as_deref(), Some(PREVIEW));

    // 之后 B 自己跳到前台（还在那次点击后 3 秒的盯守期内）：B 的善后已经收手，不再动前台。
    *front.lock().unwrap() = Some(TEXTEDIT.to_string());
    std::thread::sleep(Duration::from_millis(1000));
    assert_eq!(
        activated.lock().unwrap().clone(),
        vec![PREVIEW_PID],
        "点 A 的卡片之后，B 的善后不再动前台"
    );
    assert_eq!(FakeSystem::front_now(&front).as_deref(), Some(TEXTEDIT));
}

#[test]
fn 点卡片切前台之后_agent_对这个应用的下一次动作_善后照常登记照常工作() {
    // app.focus 停掉的是切换之前那次动作的善后，之后的动作照常开始新的盯守。
    let system = textedit_with_panel_behind_notes().raising_makes_main();
    let front = system.frontmost.clone();
    let activated = system.activated_pids.clone();
    let service = service(system);
    click_textedit_in_background(&service);
    let reply = focus(&service, TEXTEDIT, DOC_WINDOW);
    assert!(reply.get("error").is_none(), "{reply}");

    // 用户看完又回到备忘录；agent 接着在后台点文本编辑。
    *front.lock().unwrap() = Some(NOTES.to_string());
    let restores_before = activated
        .lock()
        .unwrap()
        .iter()
        .filter(|pid| **pid == NOTES_PID)
        .count();
    click_textedit_in_background(&service);

    // 文本编辑自己跳到前台：这次动作的善后还给备忘录，并在下一次回报里报一次。
    *front.lock().unwrap() = Some(TEXTEDIT.to_string());
    assert!(
        wait_for(Duration::from_secs(1), || {
            activated
                .lock()
                .unwrap()
                .iter()
                .filter(|pid| **pid == NOTES_PID)
                .count()
                > restores_before
        }),
        "下一次动作的善后没有把前台还给备忘录：激活过 {:?}",
        activated.lock().unwrap()
    );
    assert_eq!(
        read_state(&service).focus_stolen,
        Some(cu_protocol::FocusStolen {
            by: TEXTEDIT.to_string(),
            restored: true,
            other_app: false,
        }),
        "被抢的结果照常回报"
    );
}
