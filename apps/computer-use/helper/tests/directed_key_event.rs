//! 定向投递（投给指定进程、不经前台）一次按键时要建的键盘事件。
//!
//! 守的契约：事件上挂的字符与键位码，要与真实键盘按下同一个键时目标应用收到的一致。
//!
//! 为什么要锁字符：命名键（回车、Tab、空格、退格、Esc、方向键）的事件如果不挂字符，实测在别的
//! 应用开着菜单、或前台有输入框且是中文输入法时会被目标应用丢掉（推断丢在它的文本输入那一层）。
//! 挂上与真实键盘相同的字符，应用收到的字符就和用户亲手按的一样。
//!
//! 这里只锁字符与键位码；标志位随修饰键变化，不属于这组要锁的内容，所以修饰键一律传空。

// 只有 macOS 才有这个模块。
#![cfg(target_os = "macos")]

use cu_helper::macos::{DirectedKeyEvent, directed_key_event};
use cu_helper::system::KeyName;

/// 不带修饰键时算出的事件。
fn plain(key: KeyName) -> DirectedKeyEvent {
    directed_key_event(key, &[])
}

#[test]
fn 命名键挂的字符与真实键盘按下时应用收到的一致() {
    // 方向键的四个值是 AppKit 的 NSUpArrowFunctionKey、NSDownArrowFunctionKey、
    // NSLeftArrowFunctionKey、NSRightArrowFunctionKey。
    let cases = [
        ("return", KeyName::Return, '\u{000D}'),
        ("tab", KeyName::Tab, '\u{0009}'),
        ("space", KeyName::Space, '\u{0020}'),
        ("delete", KeyName::Delete, '\u{007F}'),
        ("escape", KeyName::Escape, '\u{001B}'),
        ("up", KeyName::Up, '\u{F700}'),
        ("down", KeyName::Down, '\u{F701}'),
        ("left", KeyName::Left, '\u{F702}'),
        ("right", KeyName::Right, '\u{F703}'),
    ];
    for (name, key, expected) in cases {
        let event = plain(key);
        assert_eq!(
            event.text, expected,
            "{name} 应挂 U+{:04X}，实际 U+{:04X}",
            expected as u32, event.text as u32
        );
    }
}

#[test]
fn 字符键挂的就是字符本身_大写字母也挂大写本身() {
    let cases = [
        ("小写字母 a", 'a'),
        ("大写字母 A", 'A'),
        ("数字 1", '1'),
        ("标点 /", '/'),
    ];
    for (name, character) in cases {
        let event = plain(KeyName::Char(character));
        assert_eq!(
            event.text, character,
            "{name} 应挂 {character:?}，实际 {:?}",
            event.text
        );
    }
}

#[test]
fn 命名键的键位码按标准键位() {
    // kVK_Return、kVK_Tab、kVK_Space、kVK_Delete、kVK_Escape、
    // kVK_LeftArrow、kVK_RightArrow、kVK_DownArrow、kVK_UpArrow。
    let cases = [
        ("return", KeyName::Return, 0x24u16),
        ("tab", KeyName::Tab, 0x30),
        ("space", KeyName::Space, 0x31),
        ("delete", KeyName::Delete, 0x33),
        ("escape", KeyName::Escape, 0x35),
        ("left", KeyName::Left, 0x7B),
        ("right", KeyName::Right, 0x7C),
        ("down", KeyName::Down, 0x7D),
        ("up", KeyName::Up, 0x7E),
    ];
    for (name, key, expected) in cases {
        let event = plain(key);
        assert_eq!(
            event.virtual_key, expected,
            "{name} 的键位码应为 0x{expected:02X}，实际 0x{:02X}",
            event.virtual_key
        );
    }
}

#[test]
fn 字符键大小写字母的键位码都是同一个字母键位() {
    // kVK_ANSI_A：真实键盘上大小写是同一个物理键。
    for (name, character) in [("小写字母 a", 'a'), ("大写字母 A", 'A')] {
        let event = plain(KeyName::Char(character));
        assert_eq!(
            event.virtual_key, 0x00,
            "{name} 的键位码应为 0x00（kVK_ANSI_A），实际 0x{:02X}",
            event.virtual_key
        );
    }
}
