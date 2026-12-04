//! 画中画里与平台无关的判定规则：取流尺寸、长边与帧率的上限、声明的编码档次、光标落点换算、光标显示与否、
//! 静止降透明度、判断里排除全部光标窗口。除最后一项外，实机与假系统共用这些纯函数（同 `input_target`、
//! `topmost_own_window`）；排除光标窗口只有实机在用，假系统不复现光标窗口。
//!
//! 「取流」「真实屏幕上的光标」的规则细节。

mod common;

use common::*;
use cu_helper::focus_guard::PointerOwner;
use cu_helper::h264::VIEW_CODEC;
use cu_helper::system::{
    CURSOR_ACTIVE_OPACITY, CURSOR_IDLE_FADE, CURSOR_IDLE_OPACITY, WindowAtPoint, cursor_opacity,
    cursor_screen_point, cursor_visible, pointer_owner, stream_size, topmost_own_window, view_fps,
    view_max_edge, without_cursor_windows,
};
use cu_protocol::{Point, VIEW_STREAM_MAX_EDGE, VIEW_STREAM_MAX_FPS};
use std::time::Duration;

// ---------- 取流尺寸：长边不超过上限，窗口比这小不放大，保持宽高比 ----------

#[test]
fn 窗口比长边上限大_按长边缩到上限_保持宽高比() {
    // 800×600 点的窗口在 2 倍屏上是 1600×1200 像素。
    assert_eq!(stream_size(1600.0, 1200.0, 800), (800, 600));
    // 16:9 的大窗口。
    assert_eq!(stream_size(2560.0, 1440.0, 800), (800, 450));
}

#[test]
fn 窗口比长边上限小_不放大() {
    assert_eq!(stream_size(600.0, 400.0, 800), (600, 400));
    assert_eq!(stream_size(320.0, 240.0, 800), (320, 240));
}

#[test]
fn 窗口长边正好_800_原样取() {
    assert_eq!(stream_size(800.0, 600.0, 800), (800, 600));
    assert_eq!(stream_size(600.0, 800.0, 800), (600, 800));
}

#[test]
fn 竖版窗口按高度封顶() {
    // 300×500 点的窗口在 2 倍屏上是 600×1000 像素：高是长边。
    assert_eq!(stream_size(600.0, 1000.0, 800), (480, 800));
}

#[test]
fn 极扁的窗口短边至少_1_像素() {
    assert_eq!(stream_size(4000.0, 2.0, 800), (800, 1));
}

#[test]
fn 帧率超过上限按上限取_不超过的照请求() {
    assert_eq!(VIEW_STREAM_MAX_FPS, 30);
    assert_eq!(view_fps(60), VIEW_STREAM_MAX_FPS);
    assert_eq!(view_fps(30), 30);
    assert_eq!(view_fps(15), 15);
}

#[test]
fn 帧率给_0_时至少_1() {
    assert_eq!(view_fps(0), 1);
}

// ---------- 长边上限与编码档次 ----------

#[test]
fn 请求的长边超过协议上限按上限取_不超过的照请求() {
    assert_eq!(view_max_edge(4000), VIEW_STREAM_MAX_EDGE);
    assert_eq!(view_max_edge(VIEW_STREAM_MAX_EDGE), VIEW_STREAM_MAX_EDGE);
    assert_eq!(view_max_edge(544), 544);
}

/// H.264 表 A-1 里各 level 的上限：(level_idc, 每帧最多几个宏块 MaxFS, 每秒最多几个宏块 MaxMBPS)。
/// 照规格独立写一份，不从实现里取。
const H264_LEVELS: [(u32, u64, u64); 7] = [
    (40, 8_192, 245_760),
    (41, 8_192, 245_760),
    (42, 8_704, 522_240),
    (50, 22_080, 589_824),
    (51, 36_864, 983_040),
    (52, 36_864, 2_073_600),
    (60, 139_264, 4_177_920),
];

/// 一帧 `width`×`height` 像素占几列、几行宏块（16×16，不满一块按一块算）。
fn macroblocks(width: u32, height: u32) -> (u64, u64) {
    (
        u64::from(width.div_ceil(16)),
        u64::from(height.div_ceil(16)),
    )
}

#[test]
fn 夹到上限之后最坏的取流尺寸与帧率_在编码串声明的档次之内() {
    // 编码串 `avc1.PPCCLL`：High profile，末两位是 level_idc。
    assert!(VIEW_CODEC.starts_with("avc1.64"), "{VIEW_CODEC}");
    let level = u32::from_str_radix(&VIEW_CODEC[VIEW_CODEC.len() - 2..], 16).unwrap();
    let &(_, max_fs, max_mbps) = H264_LEVELS
        .iter()
        .find(|(idc, _, _)| *idc == level)
        .unwrap_or_else(|| panic!("认不出 {VIEW_CODEC} 的 level"));
    let fps = u64::from(view_fps(u32::MAX));
    // 再大的窗口、再大的请求，长边都夹到协议上限；方形最占宏块，极扁、竖长的另看单边上限（√(8·MaxFS) 块）。
    let edge = view_max_edge(u32::MAX);
    for (width, height) in [
        (20_000.0, 20_000.0),
        (20_000.0, 1.0),
        (1.0, 20_000.0),
        (16_000.0, 13_120.0),
    ] {
        let (w, h) = stream_size(width, height, edge);
        let (columns, rows) = macroblocks(w, h);
        let frame = columns * rows;
        assert!(
            frame <= max_fs,
            "{w}×{h}：每帧 {frame} 块，超过 {VIEW_CODEC} 的 {max_fs}"
        );
        assert!(
            frame * fps <= max_mbps,
            "{w}×{h}@{fps}：每秒 {} 块，超过 {VIEW_CODEC} 的 {max_mbps}",
            frame * fps
        );
        let side = ((8 * max_fs) as f64).sqrt() as u64;
        assert!(
            columns <= side && rows <= side,
            "{w}×{h}：单边超过 {side} 块"
        );
    }
}

// ---------- 光标落点：窗口内坐标换成屏幕坐标 ----------

#[test]
fn 窗口内的落点加上窗口原点就是屏幕坐标() {
    // 标准测试窗口在屏幕 (100, 200)；窗口内 (90, 75) 是「保存」按钮的中心。
    let frame = rect(100.0, 200.0, 800.0, 600.0);
    assert_eq!(
        cursor_screen_point(frame, Point { x: 90.0, y: 75.0 }),
        Point { x: 190.0, y: 275.0 }
    );
    assert_eq!(
        cursor_screen_point(frame, Point { x: 0.0, y: 0.0 }),
        Point { x: 100.0, y: 200.0 }
    );
}

// ---------- 光标显示与否：最小化、不在当前桌面、关掉都隐藏 ----------

#[test]
fn 窗口正常显示时光标显示() {
    let window = window_info(DOC_WINDOW, true);
    assert!(cursor_visible(Some(&window)));
}

#[test]
fn 窗口最小化时光标隐藏() {
    let mut window = window_info(DOC_WINDOW, true);
    window.minimized = true;
    assert!(!cursor_visible(Some(&window)));
}

#[test]
fn 窗口不在当前桌面时光标隐藏() {
    let mut window = window_info(DOC_WINDOW, true);
    window.on_screen = false;
    assert!(!cursor_visible(Some(&window)));
}

#[test]
fn 窗口关掉时光标隐藏() {
    assert!(!cursor_visible(None));
}

// ---------- 静止 2 秒后降到 40% 透明度 ----------

#[test]
fn 静止不到阈值不降透明度() {
    assert_eq!(CURSOR_IDLE_FADE, Duration::from_secs(2));
    assert_eq!(CURSOR_ACTIVE_OPACITY, 1.0);
    assert_eq!(cursor_opacity(Duration::ZERO, CURSOR_IDLE_FADE), 1.0);
    assert_eq!(
        cursor_opacity(Duration::from_millis(1999), CURSOR_IDLE_FADE),
        1.0
    );
}

#[test]
fn 静止满阈值降到_40_透明度() {
    assert_eq!(CURSOR_IDLE_OPACITY, 0.4);
    assert_eq!(
        cursor_opacity(Duration::from_millis(2000), CURSOR_IDLE_FADE),
        0.4
    );
    assert_eq!(
        cursor_opacity(Duration::from_secs(60), CURSOR_IDLE_FADE),
        0.4
    );
}

const TARGET: u32 = 11;
const OTHER: u32 = 21;

// ---------- 判断里排除全部光标窗口 ----------

/// 另一个对话的光标窗口：几个对话同时用电脑时各有一个。
const OTHER_CURSOR: u32 = CURSOR_WINDOW + 1;

fn at_point(window_id: u32, pid: i32, layer: i64) -> WindowAtPoint {
    WindowAtPoint {
        window_id,
        pid,
        layer,
    }
}

#[test]
fn 去掉全部光标窗口_其余窗口原样保留顺序() {
    let windows = vec![
        at_point(OTHER_CURSOR, HELPER_PID, 0),
        at_point(OTHER, 600, 0),
        at_point(CURSOR_WINDOW, HELPER_PID, 0),
        at_point(TARGET, TEXTEDIT_PID, 0),
    ];
    assert_eq!(
        without_cursor_windows(windows, &[CURSOR_WINDOW, OTHER_CURSOR]),
        vec![at_point(OTHER, 600, 0), at_point(TARGET, TEXTEDIT_PID, 0)]
    );
}

#[test]
fn 没有光标显示时原样返回() {
    let windows = vec![at_point(OTHER, 600, 0), at_point(TARGET, TEXTEDIT_PID, 0)];
    assert_eq!(without_cursor_windows(windows.clone(), &[]), windows);
}

#[test]
fn 去掉全部光标窗口后_光标下面是谁按目标应用算() {
    // 两个对话的光标叠在目标窗口前面：不去掉的话，用户点在光标上会被算成点了小程序自己。
    let raw = vec![
        at_point(OTHER_CURSOR, HELPER_PID, 0),
        at_point(CURSOR_WINDOW, HELPER_PID, 0),
        at_point(TARGET, TEXTEDIT_PID, 0),
    ];
    let windows = without_cursor_windows(raw, &[CURSOR_WINDOW, OTHER_CURSOR]);
    assert_eq!(
        pointer_owner(&windows, false),
        PointerOwner::App(TEXTEDIT_PID)
    );
}

#[test]
fn 去掉全部光标窗口后_遮挡核对照旧认请求的窗口() {
    let raw = vec![
        at_point(OTHER_CURSOR, HELPER_PID, 0),
        at_point(CURSOR_WINDOW, HELPER_PID, 0),
        at_point(TARGET, TEXTEDIT_PID, 0),
    ];
    let windows = without_cursor_windows(raw, &[CURSOR_WINDOW, OTHER_CURSOR]);
    assert_eq!(
        topmost_own_window(&windows, TEXTEDIT_PID, TARGET),
        Some(TARGET)
    );
}
