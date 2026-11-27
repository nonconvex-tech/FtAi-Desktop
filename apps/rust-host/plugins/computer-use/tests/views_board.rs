//! 画中画：电脑操控这一路的卡片状态机（纯逻辑，不起宿主）。
//!
//! 卡片：每个被本轮操作过的窗口一张，本轮第一次操作时出现（只读的动作也算）；光标是画面内的
//! 比例，由动作落点换算，点击时 `pulse` 加 1，本轮结束为 null；本轮结束这个会话的卡片都变 `done`；窗口关掉它的卡片
//! 立刻消失，不经过 `done`，其他卡片不受影响。

use ftai_plugin_computer_use::views::{
    DONE_LINGER_MS, Touch, ViewBoard, ViewCard, ViewCursor, aspect_of, cursor_ratio, icon_data_url,
};

/// 与界面一半共用的契约（同 `views_remote.rs`）：完成态卡片保留多久两边同值。
const CONTRACT: &str = include_str!("fixtures/views-contract.json");

/// 测试里的「此刻」：卡片都在 1_000 毫秒前后被操作。
const NOW: u64 = 2_000;

const TEXTEDIT: &str = "com.apple.TextEdit";
const DOC: u32 = 11;
const PANEL: u32 = 12;

fn touch(session: &str, turn: u64, window_id: u32) -> Touch {
    Touch {
        session_id: session.into(),
        turn,
        window_id,
        bundle_id: TEXTEDIT.into(),
        label: "文本编辑".into(),
        icon: None,
        size: Some(if window_id == PANEL {
            (600.0, 400.0)
        } else {
            (800.0, 600.0)
        }),
        landing: None,
        click: false,
        at_ms: 1_000,
    }
}

fn card<'a>(cards: &'a [ViewCard], window_id: u32) -> &'a ViewCard {
    cards
        .iter()
        .find(|card| card.window_id == window_id)
        .unwrap_or_else(|| panic!("没有窗口 {window_id} 的卡片：{cards:?}"))
}

fn window_ids(cards: &[ViewCard]) -> Vec<u32> {
    let mut ids: Vec<u32> = cards.iter().map(|card| card.window_id).collect();
    ids.sort();
    ids
}

#[test]
fn 本轮第一次读窗口状态_出这个窗口的卡片_但没有光标() {
    let mut board = ViewBoard::new();
    assert!(board.cards("s", NOW).is_empty(), "还没操作过任何窗口");

    board.touch(touch("s", 1, DOC));

    let cards = board.cards("s", NOW);
    assert_eq!(
        cards,
        vec![ViewCard {
            window_id: DOC,
            bundle_id: TEXTEDIT.into(),
            label: "文本编辑".into(),
            icon: None,
            aspect: Some(800.0 / 600.0),
            active_at: 1_000,
            done: false,
            // 只读的动作没有落点，光标等到第一次带落点的动作才出现。
            cursor: None,
        }]
    );
}

#[test]
fn 之后第一次带落点的动作光标才出现_没有落点的动作不移动它() {
    let mut board = ViewBoard::new();
    board.touch(touch("s", 1, DOC));
    // 打字、按键：没有落点，光标仍然没有。
    board.touch(touch("s", 1, DOC));
    assert_eq!(card(&board.cards("s", NOW), DOC).cursor, None);

    // 悬停：第一次带落点，光标出现，不是点击不加脉冲。
    board.touch(Touch {
        landing: Some((200.0, 300.0)),
        ..touch("s", 1, DOC)
    });
    assert_eq!(
        card(&board.cards("s", NOW), DOC).cursor,
        Some(ViewCursor {
            x: 0.25,
            y: 0.5,
            pulse: 0
        })
    );
    // 再按键：光标留在原处。
    board.touch(touch("s", 1, DOC));
    assert_eq!(
        card(&board.cards("s", NOW), DOC).cursor,
        Some(ViewCursor {
            x: 0.25,
            y: 0.5,
            pulse: 0
        })
    );
}

#[test]
fn 再次操作同一个窗口_不多出卡片_更新时刻() {
    let mut board = ViewBoard::new();
    board.touch(touch("s", 1, DOC));
    board.touch(Touch {
        at_ms: 2_000,
        ..touch("s", 1, DOC)
    });

    let cards = board.cards("s", NOW);
    assert_eq!(cards.len(), 1, "{cards:?}");
    assert_eq!(cards[0].active_at, 2_000);
}

#[test]
fn 点击的落点换成画面比例_脉冲加一() {
    let mut board = ViewBoard::new();
    board.touch(touch("s", 1, DOC));
    board.touch(Touch {
        landing: Some((400.0, 150.0)),
        click: true,
        ..touch("s", 1, DOC)
    });
    assert_eq!(
        card(&board.cards("s", NOW), DOC).cursor,
        Some(ViewCursor {
            x: 0.5,
            y: 0.25,
            pulse: 1
        })
    );

    board.touch(Touch {
        landing: Some((200.0, 300.0)),
        click: true,
        ..touch("s", 1, DOC)
    });
    assert_eq!(
        card(&board.cards("s", NOW), DOC).cursor,
        Some(ViewCursor {
            x: 0.25,
            y: 0.5,
            pulse: 2
        })
    );
}

#[test]
fn 不是点击的落点只挪光标_脉冲不变_没有落点的动作光标不动() {
    let mut board = ViewBoard::new();
    board.touch(Touch {
        landing: Some((400.0, 150.0)),
        click: true,
        ..touch("s", 1, DOC)
    });
    // 悬停：有落点，不是点击。
    board.touch(Touch {
        landing: Some((800.0, 600.0)),
        ..touch("s", 1, DOC)
    });
    assert_eq!(
        card(&board.cards("s", NOW), DOC).cursor,
        Some(ViewCursor {
            x: 1.0,
            y: 1.0,
            pulse: 1
        })
    );
    // 按键：没有落点，光标留在原处（不回到中心）。
    board.touch(touch("s", 1, DOC));
    assert_eq!(
        card(&board.cards("s", NOW), DOC).cursor,
        Some(ViewCursor {
            x: 1.0,
            y: 1.0,
            pulse: 1
        })
    );
}

#[test]
fn 同一轮操控同一应用的两个窗口_两张卡片() {
    let mut board = ViewBoard::new();
    board.touch(touch("s", 1, DOC));
    board.touch(touch("s", 1, PANEL));

    let cards = board.cards("s", NOW);
    assert_eq!(window_ids(&cards), vec![DOC, PANEL]);
    assert_eq!(card(&cards, PANEL).aspect, Some(1.5));
}

#[test]
fn 卡片按会话分开() {
    let mut board = ViewBoard::new();
    board.touch(touch("a", 1, DOC));

    assert!(board.cards("b", NOW).is_empty());
    assert_eq!(board.bundle_of("a", DOC, NOW).as_deref(), Some(TEXTEDIT));
    assert_eq!(board.bundle_of("b", DOC, NOW), None, "别的会话的卡片不算");
    assert_eq!(board.bundle_of("a", 99, NOW), None);
}

#[test]
fn 本轮结束_这个会话的卡片都变完成_光标为空() {
    let mut board = ViewBoard::new();
    board.touch(Touch {
        landing: Some((400.0, 150.0)),
        click: true,
        ..touch("s", 1, DOC)
    });
    board.touch(touch("s", 1, PANEL));
    board.touch(touch("other", 1, 30));

    board.turn_ended("s", 1, NOW);

    let cards = board.cards("s", NOW);
    assert_eq!(
        window_ids(&cards),
        vec![DOC, PANEL],
        "完成的卡片还在，退场计时归核心"
    );
    assert!(cards.iter().all(|card| card.done), "{cards:?}");
    assert!(cards.iter().all(|card| card.cursor.is_none()), "{cards:?}");
    let other = board.cards("other", NOW);
    assert!(!other[0].done, "别的会话不受影响");
}

#[test]
fn 迟到的旧轮次结束不动新一轮的卡片() {
    let mut board = ViewBoard::new();
    board.touch(touch("s", 2, DOC));

    board.turn_ended("s", 1, NOW);

    assert!(!board.cards("s", NOW)[0].done);
}

#[test]
fn 窗口关掉_它的卡片立刻消失_不经过完成_其他卡片照常() {
    let mut board = ViewBoard::new();
    board.touch(touch("s", 1, DOC));
    board.touch(touch("s", 1, PANEL));

    let affected = board.window_closed(PANEL);

    assert_eq!(affected, vec!["s".to_string()]);
    let cards = board.cards("s", NOW);
    assert_eq!(window_ids(&cards), vec![DOC]);
    assert!(!cards[0].done, "文档卡片照常，不显示完成");
    assert_eq!(board.bundle_of("s", PANEL, NOW), None);
}

#[test]
fn 关掉的窗口不在任何卡片里_不影响任何会话() {
    let mut board = ViewBoard::new();
    board.touch(touch("s", 1, DOC));

    assert!(board.window_closed(99).is_empty());
    assert_eq!(board.cards("s", NOW).len(), 1);
}

#[test]
fn 上一轮完成的窗口在新一轮再被操作_回到没结束的样子() {
    let mut board = ViewBoard::new();
    board.touch(touch("s", 1, DOC));
    board.turn_ended("s", 1, NOW);

    board.touch(Touch {
        at_ms: 5_000,
        ..touch("s", 2, DOC)
    });

    let cards = board.cards("s", NOW);
    assert_eq!(cards.len(), 1);
    assert!(!cards[0].done);
    assert_eq!(cards[0].active_at, 5_000);
    assert_eq!(
        cards[0].cursor, None,
        "新一轮从没有光标开始，等第一次带落点的动作"
    );
}

#[test]
fn 落点换成画面比例_越界的夹进_0_到_1() {
    assert_eq!(cursor_ratio((400.0, 300.0), (800.0, 600.0)), (0.5, 0.5));
    assert_eq!(cursor_ratio((0.0, 600.0), (800.0, 600.0)), (0.0, 1.0));
    assert_eq!(cursor_ratio((-10.0, 700.0), (800.0, 600.0)), (0.0, 1.0));
    assert_eq!(cursor_ratio((900.0, -1.0), (800.0, 600.0)), (1.0, 0.0));
}

#[test]
fn 窗口尺寸不对时_落点比例取中心_宽高比未知() {
    assert_eq!(cursor_ratio((10.0, 10.0), (0.0, 600.0)), (0.5, 0.5));
    assert_eq!(aspect_of((0.0, 600.0)), None);
    assert_eq!(aspect_of((800.0, 0.0)), None);
    assert_eq!(aspect_of((800.0, 600.0)), Some(800.0 / 600.0));
}

// ---------- 图标、窗口关掉与改尺寸 ----------

#[test]
fn 卡片带应用图标_图标地址是_png_的_data_url() {
    assert_eq!(
        icon_data_url("iVBORw0KGgo="),
        "data:image/png;base64,iVBORw0KGgo="
    );
    let mut board = ViewBoard::new();
    board.touch(Touch {
        icon: Some(icon_data_url("iVBORw0KGgo=")),
        ..touch("s", 1, DOC)
    });
    assert_eq!(
        card(&board.cards("s", NOW), DOC).icon.as_deref(),
        Some("data:image/png;base64,iVBORw0KGgo=")
    );
}

#[test]
fn 改尺寸之后的落点按动作之后查到的新尺寸换算() {
    let mut board = ViewBoard::new();
    board.touch(touch("s", 1, DOC));

    // 用户把窗口拖成 400×400 点，下一次动作之后查到的是新尺寸。
    board.touch(Touch {
        size: Some((400.0, 400.0)),
        landing: Some((100.0, 300.0)),
        click: true,
        ..touch("s", 1, DOC)
    });

    assert_eq!(
        card(&board.cards("s", NOW), DOC).cursor,
        Some(ViewCursor {
            x: 0.25,
            y: 0.75,
            pulse: 1
        })
    );
}

#[test]
fn 完成态的卡片退场前一直能切前台_新一轮开始也不失效_满_30_秒不再认() {
    let contract: serde_json::Value = serde_json::from_str(CONTRACT).unwrap();
    assert_eq!(
        DONE_LINGER_MS, 30_000,
        "同核心的退场计时 AGENT_VIEW_DONE_LINGER_MS"
    );
    assert_eq!(
        contract["doneLingerMs"], DONE_LINGER_MS,
        "与界面一半共用的契约里同值"
    );
    let mut board = ViewBoard::new();
    board.touch(touch("s", 1, PANEL));
    board.touch(touch("s", 1, DOC));
    let done_at = 10_000;
    board.turn_ended("s", 1, done_at);

    // 本轮结束后马上开始新一轮，新一轮操作了别的窗口：上一轮完成态的面板卡片照样认。
    board.touch(Touch {
        at_ms: done_at + 100,
        ..touch("s", 2, DOC)
    });
    assert_eq!(
        board.bundle_of("s", PANEL, done_at + 100).as_deref(),
        Some(TEXTEDIT),
        "新一轮开始不提前失效"
    );
    assert_eq!(
        board
            .bundle_of("s", PANEL, done_at + DONE_LINGER_MS - 1)
            .as_deref(),
        Some(TEXTEDIT),
        "退场之前一直认"
    );
    assert_eq!(
        board.bundle_of("s", PANEL, done_at + DONE_LINGER_MS),
        None,
        "满 30 秒不再认"
    );
    assert_eq!(
        board
            .bundle_of("s", DOC, done_at + DONE_LINGER_MS + 5_000)
            .as_deref(),
        Some(TEXTEDIT),
        "新一轮又操作过、没在完成态的卡片照常认"
    );
}

#[test]
fn 完成态卡片的窗口已经关掉_不再认() {
    let mut board = ViewBoard::new();
    board.touch(touch("s", 1, PANEL));
    board.turn_ended("s", 1, NOW);

    board.window_closed(PANEL);

    assert_eq!(board.bundle_of("s", PANEL, NOW + 1), None);
}

// ---------- 完成态退场 ----------

#[test]
fn 完成态满_30_秒后_这个会话再推的整组里不再有那张旧卡片() {
    let mut board = ViewBoard::new();
    board.touch(touch("s", 1, PANEL));
    let done_at = 10_000;
    board.turn_ended("s", 1, done_at);

    let lingering = board.cards("s", done_at + DONE_LINGER_MS - 1);
    assert_eq!(window_ids(&lingering), vec![PANEL], "30 秒以内照常返回");
    assert!(lingering[0].done);

    // 满 30 秒后这个会话又有卡片变化：新一轮操作了文档窗口。
    let later = done_at + DONE_LINGER_MS + 1_000;
    board.touch(Touch {
        at_ms: later,
        ..touch("s", 2, DOC)
    });
    let cards = board.cards("s", later);

    assert_eq!(
        window_ids(&cards),
        vec![DOC],
        "推送的整组里不再有那张旧卡片：{cards:?}"
    );
    assert_eq!(board.bundle_of("s", PANEL, later), None);
    assert_eq!(
        board.watched(later),
        vec![(DOC, TEXTEDIT.to_string())],
        "旧卡片也从记录里去掉了"
    );
}

#[test]
fn 正好满_30_秒的完成态卡片不再返回() {
    let mut board = ViewBoard::new();
    board.touch(touch("s", 1, PANEL));
    board.turn_ended("s", 1, 10_000);

    assert!(board.cards("s", 10_000 + DONE_LINGER_MS).is_empty());
}

#[test]
fn 过期之后新一轮重新操作同一窗口_照常出卡片() {
    let mut board = ViewBoard::new();
    board.touch(touch("s", 1, PANEL));
    board.turn_ended("s", 1, 10_000);
    let later = 10_000 + DONE_LINGER_MS + 5_000;
    assert!(board.cards("s", later).is_empty());

    board.touch(Touch {
        at_ms: later,
        ..touch("s", 2, PANEL)
    });

    let cards = board.cards("s", later);
    assert_eq!(window_ids(&cards), vec![PANEL]);
    assert!(!cards[0].done, "新一轮操作过，不是完成态");
    assert_eq!(
        board.bundle_of("s", PANEL, later).as_deref(),
        Some(TEXTEDIT)
    );
}

#[test]
fn 过期的只是那个会话的完成态卡片_别的会话与没结束的卡片不动() {
    let mut board = ViewBoard::new();
    board.touch(touch("a", 1, PANEL));
    board.turn_ended("a", 1, 10_000);
    board.touch(touch("a", 2, DOC));
    board.touch(touch("b", 1, 30));
    let later = 10_000 + DONE_LINGER_MS + 1;

    assert_eq!(window_ids(&board.cards("a", later)), vec![DOC]);
    assert_eq!(window_ids(&board.cards("b", later)), vec![30]);
}

// ── 插件按板上的卡片盯窗口（`view.watch`） ────────────────────────────────

fn touch_app(session: &str, turn: u64, window_id: u32, bundle_id: &str) -> Touch {
    Touch {
        bundle_id: bundle_id.into(),
        ..touch(session, turn, window_id)
    }
}

#[test]
fn 该盯的窗口_各会话卡片的窗口都算_同一个窗口只算一次_带包名() {
    let mut board = ViewBoard::new();
    board.touch(touch("a", 1, DOC));
    board.touch(touch("a", 1, PANEL));
    // 另一个会话也操作了同一个窗口：只盯一路。
    board.touch(touch("b", 1, DOC));
    board.touch(touch_app("b", 1, 21, "com.apple.Notes"));

    assert_eq!(
        board.watched(NOW),
        vec![
            (DOC, TEXTEDIT.to_string()),
            (PANEL, TEXTEDIT.to_string()),
            (21, "com.apple.Notes".to_string()),
        ]
    );
}

#[test]
fn 该盯的窗口_完成态退场前照样盯_满_30_秒不再盯() {
    let mut board = ViewBoard::new();
    board.touch(touch("s", 1, DOC));
    board.touch(touch("s", 1, PANEL));
    let done_at = 5_000;
    board.turn_ended("s", 1, done_at);

    assert_eq!(
        board.watched(done_at + DONE_LINGER_MS - 1),
        vec![(DOC, TEXTEDIT.to_string()), (PANEL, TEXTEDIT.to_string())],
        "完成态卡片在退场前窗口关掉也要立刻退场，所以照样盯"
    );
    assert_eq!(
        board.watched(done_at + DONE_LINGER_MS),
        Vec::<(u32, String)>::new(),
        "满 30 秒（含正好等于）卡片已退场，不再盯"
    );
}

#[test]
fn 该盯的窗口_卡片退场之后不再盯() {
    let mut board = ViewBoard::new();
    board.touch(touch("s", 1, DOC));
    board.touch(touch("s", 1, PANEL));

    board.window_closed(PANEL);
    assert_eq!(board.watched(NOW), vec![(DOC, TEXTEDIT.to_string())]);

    board.window_closed(DOC);
    assert!(board.watched(NOW).is_empty(), "两张都退场了");
}

#[test]
fn 最早一张完成态卡片满_30_秒的时刻_没有完成态时为空() {
    let mut board = ViewBoard::new();
    board.touch(touch("a", 1, DOC));
    assert_eq!(board.next_expiry(), None, "还没有完成态卡片");

    board.turn_ended("a", 1, 7_000);
    board.touch(touch("b", 1, PANEL));
    board.turn_ended("b", 1, 4_000);

    assert_eq!(
        board.next_expiry(),
        Some(4_000 + DONE_LINGER_MS),
        "取各会话里最早的那张"
    );

    // b 的卡片在新一轮又被操作，不再是完成态：只剩 a 的。
    board.touch(touch("b", 2, PANEL));
    assert_eq!(board.next_expiry(), Some(7_000 + DONE_LINGER_MS));
}
