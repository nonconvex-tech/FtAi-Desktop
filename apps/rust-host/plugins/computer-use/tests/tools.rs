//! 工具定义：15 个名字、显示标题、按窗口操作的参数、
//! 以及每个工具在授权与占用上的分类。

use std::collections::BTreeSet;

use ftai_plugin_computer_use::tools::{FREE, NAMES, PERMISSION_ONLY};
use ftai_plugin_computer_use::{ToolClass, platform_supported, tool_class, tool_schemas};

#[test]
fn 十五个工具都注册了且名字与契约一致() {
    let schemas = tool_schemas();
    assert_eq!(schemas.len(), NAMES.len(), "工具数量");
    let names: BTreeSet<&str> = schemas.iter().map(|schema| schema.name.as_str()).collect();
    assert_eq!(names, NAMES.iter().copied().collect::<BTreeSet<_>>());
    // 每个工具都要有说明，否则模型不知道什么时候用。
    for schema in &schemas {
        assert!(
            !schema.description.trim().is_empty(),
            "{} 缺说明",
            schema.name
        );
    }
}

#[test]
fn 每个工具都带显示标题() {
    for schema in tool_schemas() {
        let properties = schema.parameters["properties"]
            .as_object()
            .unwrap_or_else(|| panic!("{} 的参数不是对象", schema.name));
        assert!(
            properties.contains_key("display_title"),
            "{} 缺 display_title",
            schema.name
        );
        let required: Vec<&str> = schema.parameters["required"]
            .as_array()
            .unwrap_or_else(|| panic!("{} 没有 required", schema.name))
            .iter()
            .filter_map(|value| value.as_str())
            .collect();
        assert!(
            required.contains(&"display_title"),
            "{} 的 display_title 必须是必填",
            schema.name
        );
    }
}

#[test]
fn 除列应用外都按窗口操作() {
    for schema in tool_schemas() {
        let properties = &schema.parameters["properties"];
        if schema.name == FREE {
            assert!(
                properties.get("window_id").is_none(),
                "列应用是应用级的，不该要 window_id"
            );
        } else {
            assert!(
                properties.get("window_id").is_some(),
                "{} 要按窗口操作",
                schema.name
            );
        }
    }
}

#[test]
fn 授权与占用的分类() {
    assert_eq!(tool_class(FREE), Some(ToolClass::Free));
    assert_eq!(tool_class(PERMISSION_ONLY), Some(ToolClass::Permission));
    for name in NAMES {
        if name == FREE || name == PERMISSION_ONLY {
            continue;
        }
        assert_eq!(
            tool_class(name),
            Some(ToolClass::PermissionAndOccupancy),
            "{name}"
        );
    }
    assert_eq!(tool_class("computer_nothing"), None);
}

#[test]
fn 点击工具说明在第一句后补上_截图里看得见却没有编号的控件可以按坐标点() {
    // 企业微信会议卡片上的按钮在截图里看得见、元素列表里没有，
    // 模型要知道这时按坐标点，而不是转去别处。
    let schema = tool_schemas()
        .into_iter()
        .find(|schema| schema.name == "computer_click")
        .expect("注册了 computer_click");
    let first = "Click an element by number, or a point inside the window.";
    let added = "Controls that are visible in the screenshot but have no element number can be \
                 clicked by point.";
    assert!(
        schema.description.starts_with(&format!("{first} {added}")),
        "新句紧跟在第一句之后：{}",
        schema.description
    );
    assert_eq!(
        schema.description.matches(added).count(),
        1,
        "{}",
        schema.description
    );
}

#[test]
fn 输入文字走打字工具_按键工具说明讲清字符键会被系统自动更正() {
    // 只改说明：逐个按字符键会经过系统自动更正（句首大写、弯引号、破折号），
    // 只打一个词时还会留下更正气泡；打字工具直接写进文本框，不受影响。两边说明互相指向、说法一致。
    let find = |name: &str| {
        tool_schemas()
            .into_iter()
            .find(|schema| schema.name == name)
            .unwrap_or_else(|| panic!("注册了 {name}"))
    };
    let press = find("computer_press_key");
    assert!(
        press
            .description
            .contains("To enter text, use computer_type_text"),
        "{}",
        press.description
    );
    assert!(
        press.description.contains("autocorrect"),
        "{}",
        press.description
    );
    let typing = find("computer_type_text");
    assert!(
        typing
            .description
            .contains("Use this, not computer_press_key, to enter text."),
        "{}",
        typing.description
    );
}

#[test]
fn 只有_macos14及以上才支持() {
    assert!(platform_supported("macos", "14.0"));
    assert!(platform_supported("macos", "14.6.1"));
    assert!(platform_supported("macos", "15.3.1"));
    assert!(!platform_supported("macos", "13.6.9"));
    assert!(!platform_supported("linux", "6.8"));
    assert!(!platform_supported("windows", "11.0"));
    // 版本号写坏时按不支持处理，不能猜成「最新」。
    assert!(!platform_supported("macos", ""));
    assert!(!platform_supported("macos", "fourteen"));
}

#[test]
fn 参数默认值上限与前置要求已在_schema_写清且点击不提_browser() {
    let schemas = tool_schemas();
    let find = |name: &str| {
        schemas
            .iter()
            .find(|schema| schema.name == name)
            .unwrap_or_else(|| panic!("缺 {name}"))
    };
    let state = find("computer_get_app_state");
    assert!(
        state.parameters["properties"]["max_elements"]["description"]
            .as_str()
            .unwrap()
            .contains("100")
    );
    assert_eq!(state.parameters["properties"]["max_edge"]["minimum"], 1);
    assert!(
        state.parameters["properties"]["max_edge"]["description"]
            .as_str()
            .unwrap()
            .contains("1568")
    );

    let search = find("computer_find");
    assert!(
        search.parameters["properties"]["role"]["description"]
            .as_str()
            .unwrap()
            .contains("case-sensitive")
    );
    assert!(
        search.parameters["properties"]["limit"]["description"]
            .as_str()
            .unwrap()
            .contains("20")
    );
    assert!(search.description.contains("at least one of role or text"));

    let scroll = find("computer_scroll");
    assert_eq!(scroll.parameters["properties"]["amount"]["minimum"], 1);
    assert_eq!(scroll.parameters["properties"]["amount"]["maximum"], 10);
    assert!(scroll.description.contains("scroll-wheel"));

    let hover = find("computer_hover");
    assert_eq!(hover.parameters["properties"]["dwell_ms"]["maximum"], 1500);
    assert!(
        hover.parameters["properties"]["dwell_ms"]["description"]
            .as_str()
            .unwrap()
            .contains("800")
    );
    assert!(
        hover.parameters["properties"]["element"]["description"]
            .as_str()
            .unwrap()
            .contains("exactly one")
    );

    let type_text = find("computer_type_text");
    assert!(type_text.description.contains("computer_get_app_state"));

    let click = find("computer_click");
    assert!(!click.description.contains("browser_*"));
    assert!(
        click.parameters["properties"]["display_title"]["description"]
            .as_str()
            .unwrap()
            .contains("user's current language")
    );
}
