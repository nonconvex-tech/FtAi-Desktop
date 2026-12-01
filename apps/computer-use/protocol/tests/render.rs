//! 验收场景 11：文字渲染——有编号、角色、标题；超长值截断到 200 字；
//! 前 K 个之外的不出现但写明还有多少。

use cu_protocol::{
    AppInfo, AppStateResult, Element, FocusStolen, MAX_VALUE_CHARS, PermissionsRequestResult,
    Screenshot, render_permissions_request, render_state, truncate_value,
};

fn element(index: u32, role: &str, title: &str) -> Element {
    Element {
        index,
        role: role.to_string(),
        subrole: None,
        title: Some(title.to_string()),
        value: None,
        description: None,
        enabled: true,
        focused: false,
        selected: false,
        actions: vec!["AXPress".to_string()],
        value_settable: false,
        frame: None,
        depth: 0,
    }
}

fn state(elements: Vec<Element>, total_elements: usize) -> AppStateResult {
    AppStateResult {
        app: AppInfo {
            bundle_id: "com.apple.TextEdit".to_string(),
            name: "文本编辑".to_string(),
            pid: 501,
        },
        window_id: 11,
        launched: false,
        launched_ms: None,
        focus_stolen: None,
        total_elements,
        elements,
        focused: None,
        selected_text: None,
        truncated: None,
        hidden_items: 0,
        screenshot: None,
        screenshot_error: None,
        changes: None,
        settle: None,
    }
}

/// `text` 里有没有 `number` 这个独立的数字（前后不紧挨别的数字），
/// 避免把编号 1 误认成 12 的一部分。
fn has_number(text: &str, number: usize) -> bool {
    let digits = number.to_string();
    let chars: Vec<char> = text.chars().collect();
    let target: Vec<char> = digits.chars().collect();
    (0..chars.len()).any(|start| {
        let end = start + target.len();
        end <= chars.len()
            && chars[start..end] == target[..]
            && (start == 0 || !chars[start - 1].is_ascii_digit())
            && (end == chars.len() || !chars[end].is_ascii_digit())
    })
}

/// 找到含这个标题的那一行。
fn line_with<'a>(text: &'a str, title: &str) -> &'a str {
    text.lines()
        .find(|line| line.contains(title))
        .unwrap_or_else(|| panic!("渲染结果里没有「{title}」：\n{text}"))
}

/// `after` 比 `before` 多出来的行。`before` 的每一行都要原样保留、顺序不变，否则测试失败。
fn added_lines<'a>(before: &str, after: &'a str) -> Vec<&'a str> {
    let mut old = before.lines().peekable();
    let mut added = Vec::new();
    for line in after.lines() {
        if old.peek() == Some(&line) {
            old.next();
        } else {
            added.push(line);
        }
    }
    assert_eq!(old.next(), None, "已有的行不能改：\n{after}");
    added
}

#[test]
fn 启动耗时有才写_只多一行_已有的行不变() {
    let mut result = state(Vec::new(), 0);
    result.launched = true;
    let without = render_state(&result, false);
    assert!(without.contains("Launched in background"), "{without}");
    assert!(!without.contains(" ms"), "没有耗时就不写：\n{without}");

    // 换一组数也要成立；0 毫秒也算有。
    for ms in [0, 1_234, 75_123] {
        result.launched_ms = Some(ms);
        let text = render_state(&result, false);
        let added = added_lines(&without, &text);
        assert_eq!(added.len(), 1, "耗时占一行：\n{text}");
        assert!(
            has_number(added[0], ms as usize) && added[0].contains(" ms"),
            "要写明耗时：{}",
            added[0]
        );
    }
}

#[test]
fn 截图路径有才写_只多一行_已有的行不变() {
    let mut result = state(Vec::new(), 0);
    let without = render_state(&result, false);
    assert!(
        !without.contains("Screenshot"),
        "没有截图就不写：\n{without}"
    );

    for path in [
        "/tmp/a/window-11-3.jpg",
        "/var/folders/x/T/ftai-cu-screenshots/window-7-12.jpg",
        "/tmp/带 空格/window-1-0.jpg",
    ] {
        result.screenshot = Some(Screenshot {
            path: path.to_string(),
            width: 800,
            height: 600,
            scale: 2.0,
        });
        let text = render_state(&result, false);
        let added = added_lines(&without, &text);
        assert_eq!(added.len(), 2, "尺寸一行、路径一行：\n{text}");
        // 坐标就是截图像素，不再给模型 scale，免得它再换算一遍。
        assert_eq!(added[0], "Screenshot: 800x600 px.");
        assert!(added[1].contains(path), "要写明路径：{}", added[1]);
    }
}

#[test]
fn 截图路径里的换行不能伪造出新的行() {
    let mut result = state(Vec::new(), 0);
    let without = render_state(&result, false);
    result.screenshot = Some(Screenshot {
        path: "/tmp/a\nFocused: 伪造的一行".to_string(),
        width: 800,
        height: 600,
        scale: 2.0,
    });
    let text = render_state(&result, false);
    let added = added_lines(&without, &text);
    assert_eq!(added.len(), 2, "路径只占一行：\n{text}");
    assert!(
        !text.lines().any(|line| line.starts_with("Focused:")),
        "{text}"
    );
}

#[test]
fn 启动耗时没有就不写_有就写_旧结果没有这个字段也读得出() {
    let mut result = state(Vec::new(), 0);
    let wire = serde_json::to_value(&result).expect("能序列化");
    assert!(wire.get("launched_ms").is_none(), "{wire}");

    result.launched = true;
    result.launched_ms = Some(75_123);
    let wire = serde_json::to_value(&result).expect("能序列化");
    assert_eq!(wire["launched_ms"], 75_123);
    let back: AppStateResult = serde_json::from_value(wire).expect("读得回来");
    assert_eq!(back, result);
}

#[test]
fn 每个元素一行带编号角色标题() {
    let elements = vec![
        element(1, "AXButton", "保存"),
        element(2, "AXTextField", "文件名"),
        element(13, "AXCheckBox", "隐藏扩展名"),
    ];
    let text = render_state(&state(elements.clone(), 3), false);
    for e in &elements {
        let title = e.title.as_deref().unwrap();
        let line = line_with(&text, title);
        assert!(
            line.contains(&e.role),
            "「{title}」那一行要有角色 {}：{line}",
            e.role
        );
        assert!(
            has_number(line, e.index as usize),
            "「{title}」那一行要有编号 {}：{line}",
            e.index
        );
    }
}

#[test]
fn 值可写的元素标出_editable() {
    let mut recipient = element(1, "AXTextField", "收件人");
    recipient.actions.clear();
    recipient.value_settable = true;
    let send = element(2, "AXButton", "发送");
    let text = render_state(&state(vec![recipient, send], 2), false);

    // 约定：值可写的元素那一行带独立的词 editable（前后是空白或行首行尾）。
    let has_editable = |line: &str| line.split_whitespace().any(|word| word == "editable");
    assert!(
        has_editable(line_with(&text, "收件人")),
        "值可写的那一行要标出 editable：\n{text}"
    );
    assert!(
        !has_editable(line_with(&text, "发送")),
        "值不可写的那一行不能标：\n{text}"
    );
}

#[test]
fn 超长值截断到_200_字() {
    let mut long = element(1, "AXTextArea", "正文");
    // 前 200 个字都是「甲」，之后是「乙」：截断后「乙」一个都不能出现。
    long.value = Some(format!("{}{}", "甲".repeat(200), "乙".repeat(100)));
    let text = render_state(&state(vec![long], 1), false);
    assert!(
        text.contains(&"甲".repeat(200)),
        "前 200 个字要保留：\n{text}"
    );
    assert!(!text.contains('乙'), "第 201 个字起不得出现：\n{text}");
}

#[test]
fn 前_k_个之外的不出现但写明还有多少() {
    let elements = vec![
        element(1, "AXButton", "保存"),
        element(2, "AXButton", "取消"),
        element(3, "AXButton", "关闭"),
    ];
    // 编号表一共 250 个，摘要只带了前 3 个：要写明还有 247 个。
    let text = render_state(&state(elements, 250), false);
    assert!(has_number(&text, 247), "要写明还有 247 个：\n{text}");
    let element_lines = ["保存", "取消", "关闭"]
        .iter()
        .filter(|title| text.contains(*title))
        .count();
    assert_eq!(element_lines, 3, "摘要里的 3 个都要列出：\n{text}");
}

#[test]
fn 截断值的边界() {
    assert_eq!(MAX_VALUE_CHARS, 200);
    assert_eq!(truncate_value(""), "");
    assert_eq!(truncate_value("短值"), "短值");

    // 正好 200 个字：原样返回，不加省略标记。
    let exact = "字".repeat(200);
    assert_eq!(truncate_value(&exact), exact);

    // 201 个字：保留前 200 个，最多再带一个省略标记。
    let over = format!("{}乙", "甲".repeat(200));
    let cut = truncate_value(&over);
    assert!(cut.starts_with(&"甲".repeat(200)), "{cut}");
    assert!(!cut.contains('乙'), "{cut}");
    assert!(
        cut.chars().count() <= 201,
        "截断后最多 201 个字符：{}",
        cut.chars().count()
    );

    // 按字符而不是字节截：多字节字符不能被切坏（能当 &str 返回就说明没切坏），
    // 也不能因为按字节算而截得过短。
    let emoji = "😀".repeat(300);
    let cut = truncate_value(&emoji);
    assert!(cut.starts_with(&"😀".repeat(200)), "按字符保留 200 个");
    assert!(cut.chars().count() <= 201);
}

// ---------- 所有写进文字的字段都转义 ----------

/// 每个写进文字的字段里都夹一段 `sep` 加伪造内容。`sep` 为换行时是攻击样本，为空格时是对照。
fn forged_state(sep: &str) -> AppStateResult {
    let mut forged = element(1, &format!("AXButton{sep}FAKE-ROLE"), "");
    forged.subrole = Some(format!("AXSub{sep}FAKE-SUBROLE"));
    forged.title = Some(format!("他说\"你好\"{sep}FAKE-TITLE"));
    forged.value = Some(format!("正文{sep}FAKE-VALUE"));
    forged.description = Some(format!("说明{sep}FAKE-DESC"));
    forged.actions = vec!["AXPress".to_string(), format!("AXShowMenu{sep}FAKE-ACTION")];
    let mut result = state(vec![forged.clone(), element(2, "AXButton", "发送")], 2);
    result.app.bundle_id = format!("com.example.evil{sep}FAKE-BUNDLE");
    result.app.name = format!("应用{sep}FAKE-NAME");
    result.focus_stolen = Some(FocusStolen {
        by: format!("com.example.thief{sep}FAKE-THIEF"),
        restored: false,
        other_app: false,
    });
    result.focused = Some(forged);
    result.selected_text = Some(format!("选中{sep}FAKE-SELECTED"));
    result
}

#[test]
fn 写进文字的字段都转义_换行伪造不出新行() {
    let attack = render_state(&forged_state("\n"), false);
    let control = render_state(&forged_state(" "), false);

    // 字段里的换行不会多出行：与把换行换成空格的对照样本行数相同。
    assert_eq!(
        attack.lines().count(),
        control.lines().count(),
        "字段里的换行变成了新的行：\n{attack}"
    );
    // 伪造的内容不会成为独立的一行。
    for line in attack.lines() {
        assert!(
            !line.trim_start().starts_with("FAKE-"),
            "伪造内容成了独立的一行「{line}」：\n{attack}"
        );
    }
    // 写法与标题、值一致：每个字段各自加引号，换行与引号按字符串字面量的规则转义。
    let sample = forged_state("\n");
    let forged = &sample.elements[0];
    let fields = [
        forged.role.clone(),
        forged.subrole.clone().unwrap(),
        forged.title.clone().unwrap(),
        forged.value.clone().unwrap(),
        forged.description.clone().unwrap(),
        forged.actions[1].clone(),
        sample.app.bundle_id.clone(),
        sample.app.name.clone(),
        sample.focus_stolen.clone().unwrap().by,
    ];
    for raw in fields {
        let quoted = format!("{raw:?}");
        assert!(attack.contains(&quoted), "要写成 {quoted}：\n{attack}");
    }
}

// ---------- 授权请求没弹框时的提示 ----------
//
// 屏幕录制列表里没有这个应用时，打开系统设置页也找不到它，用户只能自己摸索着点 `+`。
// 渲染给模型看的文字里要明确写出「手动把应用加入列表并打开开关」，模型才有话可对用户说。

/// 提示里有没有「去系统设置里手动把它加入列表、打开开关」这件事。
/// 只看关键词，不锁死措辞。
fn mentions_manual_hint(text: &str) -> bool {
    let lower = text.to_lowercase();
    let mentions_add = lower.contains("add");
    let mentions_toggle = ["switch", "toggle", "enable"]
        .iter()
        .any(|word| lower.contains(word));
    mentions_add && mentions_toggle
}

#[test]
fn 没弹框但打开了设置且仍未授权_要写明手动加入列表并打开开关() {
    let text = render_permissions_request(&PermissionsRequestResult {
        prompted: false,
        opened_settings: true,
        granted: false,
    });
    assert!(
        mentions_manual_hint(&text),
        "要写明手动把应用加入列表并打开开关：{text}"
    );
    assert!(
        text.to_lowercase().contains("settings"),
        "要指出是在系统设置里操作：{text}"
    );
}

#[test]
fn 守卫_已经授权时不该出现手动加入列表的提示() {
    let text = render_permissions_request(&PermissionsRequestResult {
        prompted: false,
        opened_settings: true,
        granted: true,
    });
    assert!(
        !mentions_manual_hint(&text),
        "已经授权了还教用户加列表，只会误导：{text}"
    );
}

#[test]
fn 守卫_真的弹了框时不该出现手动加入列表的提示() {
    let text = render_permissions_request(&PermissionsRequestResult {
        prompted: true,
        opened_settings: false,
        granted: false,
    });
    assert!(
        !mentions_manual_hint(&text),
        "弹了框就由系统引导用户，不该再写手动加入：{text}"
    );
}

// ---------- 没读全时告诉模型（照 Claude） ----------

#[test]
fn 读状态没读全_写明没列出的部分查找也找不到_看得见的用截图坐标() {
    let mut truncated = state(vec![element(1, "AXButton", "保存")], 1);
    truncated.truncated = Some(cu_protocol::Truncation::TimeLimit);

    let text = render_state(&truncated, false);

    let line = text
        .lines()
        .find(|line| line.starts_with("Traversal truncated"))
        .unwrap_or_else(|| panic!("要有截断那一行：{text}"));
    assert!(line.contains("time limit reached"), "{line}");
    assert!(
        line.contains("computer_find"),
        "说明查找也找不到没读到的部分：{line}"
    );
    assert!(
        line.contains("screenshot coordinates"),
        "让模型用截图坐标：{line}"
    );
}

fn found(
    elements: Vec<Element>,
    truncated: Option<cu_protocol::Truncation>,
) -> cu_protocol::AppFindResult {
    cu_protocol::AppFindResult {
        elements,
        truncated,
        hidden_items: 0,
    }
}

#[test]
fn 查找没找到且编号表没读全_说明没读到的部分没搜_看得见的用截图坐标() {
    let text = cu_protocol::render_find(
        &found(Vec::new(), Some(cu_protocol::Truncation::NodeLimit)),
        None,
    );

    assert!(text.starts_with("No elements matched."), "{text}");
    assert!(
        text.contains("node limit reached"),
        "写明为什么没读全：{text}"
    );
    assert!(text.contains("computer_get_app_state"), "{text}");
    assert!(text.contains("screenshot coordinates"), "{text}");
}

#[test]
fn 查找没找到且编号表读全了_只说没找到() {
    assert_eq!(
        cu_protocol::render_find(&found(Vec::new(), None), None),
        "No elements matched."
    );
}

#[test]
fn 查找找到了_照旧每个元素一行_不加没读全的说明() {
    let mut cancel = element(1441, "AXButton", "取消");
    cancel.enabled = false;
    let text = cu_protocol::render_find(
        &found(
            vec![element(7, "AXButton", "保存"), cancel],
            Some(cu_protocol::Truncation::TimeLimit),
        ),
        None,
    );

    assert_eq!(text.lines().count(), 2, "{text}");
    assert!(text.starts_with("[7] AXButton title=\"保存\""), "{text}");
    assert!(
        text.contains("[1441] AXButton title=\"取消\" disabled"),
        "{text}"
    );
    assert!(
        !text.contains("screenshot coordinates"),
        "找到了就不加说明：{text}"
    );
}

// ---------- 滚出可视区没读的行 ----------

#[test]
fn 有滚出可视区的行_编号表写明几行没列出_提示先滚动再读() {
    let mut shown = state(vec![element(1, "AXButton", "取消")], 1);
    shown.hidden_items = 290;

    let text = render_state(&shown, false);

    let line = text
        .lines()
        .find(|line| has_number(line, 290))
        .unwrap_or_else(|| panic!("要写明有几行没列出：{text}"));
    assert!(line.contains("scrolled out of view"), "{line}");
    assert!(line.contains("Scroll"), "提示先滚动：{line}");
    assert!(
        line.contains("computer_get_app_state"),
        "滚完再读一次：{line}"
    );
}

#[test]
fn 没有滚出可视区的行_编号表不写这句() {
    let text = render_state(&state(vec![element(1, "AXButton", "取消")], 1), false);
    assert!(!text.contains("scrolled out of view"), "{text}");
}

fn found_hidden(elements: Vec<Element>, hidden_items: usize) -> cu_protocol::AppFindResult {
    cu_protocol::AppFindResult {
        elements,
        truncated: None,
        hidden_items,
    }
}

#[test]
fn 查找没命中且有滚出可视区的行_说明那些行没搜_提示先滚动() {
    let text = cu_protocol::render_find(&found_hidden(Vec::new(), 290), None);

    assert!(text.starts_with("No elements matched."), "{text}");
    assert!(has_number(&text, 290), "写明几行没搜：{text}");
    assert!(text.contains("scrolled out of view"), "{text}");
    assert!(text.contains("Scroll"), "提示先滚动：{text}");
}

#[test]
fn 查找命中了也写明还有几行滚出可视区没搜() {
    let text =
        cu_protocol::render_find(&found_hidden(vec![element(3, "AXButton", "取消")], 5), None);

    assert!(text.contains("[3]"), "{text}");
    let line = text
        .lines()
        .find(|line| has_number(line, 5) && line.contains("scrolled out of view"))
        .unwrap_or_else(|| panic!("要写明还有几行没搜：{text}"));
    assert!(line.contains("not searched"), "{line}");
}
