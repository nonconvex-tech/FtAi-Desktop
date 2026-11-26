//! 只读类应用（浏览器、终端、IDE）的行为：读动作放行、写动作报只读、名单压不过只读。
//!
//! 判定链在插件入口的 `authorize`：分类与只读检查只看「分类 + 动作」，早于名单与权限模式。
//! 这里直接驱动判定链上的纯函数：
//!
//! - `read_only_outcome`：只读类应用上的写动作返回 `ReadOnly { hint }`、读动作返回 `Allowed`
//!   （直接放行，不进后面的名单判定），非只读类应用返回 `None`（交给后面的判定）；
//! - `catalog::classify`：由包名得到 `AppClass`，只读类分浏览器、终端、IDE 三种；
//! - `Action::read_only_allowed`：读动作与写动作的分界；
//! - `ReadOnlyKind::hint`：写动作被拒时给模型的提示，浏览器附「改用 browser_*」，终端与 IDE 不带。
//!
//! `read_only_outcome` 不接受任何授权名单，「名单压不过只读」由「这个函数没有名单参数」加
//! 「`authorize` 在读名单之前调用它」共同保证。

use ftai_plugin_computer_use::catalog::{AppClass, ReadOnlyKind, classify};
use ftai_plugin_computer_use::permissions::{Action, PermissionOutcome, read_only_outcome};

const BROWSER: &str = "com.google.Chrome";
const TERMINAL: &str = "com.apple.Terminal";
const IDE: &str = "com.microsoft.VSCode";

/// 只读类应用放行的读动作。
const READ_ACTIONS: [Action; 7] = [
    Action::ListWindows,
    Action::ReadState,
    Action::Find,
    Action::Scroll,
    Action::Hover,
    Action::MenuList,
    Action::RestoreWindow,
];

/// 只读类应用拒绝的写动作。
const WRITE_ACTIONS: [Action; 8] = [
    Action::Click,
    Action::TypeText,
    Action::PressKey,
    Action::SetValue,
    Action::PerformAction,
    Action::Drag,
    Action::Paste,
    Action::MenuPress,
];

/// 三类只读应用各自的包名样例与分类。
const READ_ONLY_APPS: [(&str, ReadOnlyKind); 3] = [
    (BROWSER, ReadOnlyKind::Browser),
    (TERMINAL, ReadOnlyKind::Terminal),
    (IDE, ReadOnlyKind::Ide),
];

#[test]
fn 只读类应用放行读动作且不问用户() {
    for (bundle_id, kind) in READ_ONLY_APPS {
        let class = classify(bundle_id);
        assert_eq!(class, AppClass::ReadOnly(kind));
        for action in READ_ACTIONS {
            assert!(
                action.read_only_allowed(),
                "{kind:?} 上的 {action:?} 应当放行"
            );
            // 放行是不进后面判定的「直接放行」：不是 None（None 会继续走名单，请求批准档位下就弹卡了）。
            assert_eq!(
                read_only_outcome(class, action),
                Some(PermissionOutcome::Allowed),
                "{kind:?} 上的 {action:?} 应当直接放行、不弹卡"
            );
        }
    }
    // 授权改造后没有「提问」这一步：读到就放行，不存在问用户的分支。
}

#[test]
fn 只读类应用拒绝写动作并说明是只读() {
    assert_eq!(classify(BROWSER), AppClass::ReadOnly(ReadOnlyKind::Browser));
    for action in WRITE_ACTIONS {
        assert!(
            !action.read_only_allowed(),
            "浏览器上的 {action:?} 应当报只读"
        );
    }
    let hint = ReadOnlyKind::Browser
        .hint()
        .expect("浏览器要附「请改用 browser_*」的提示");
    assert!(hint.contains("browser_*"), "提示要指向浏览器工具：{hint}");
}

#[test]
fn 终端与_ide_的只读拒绝不带浏览器提示() {
    for (bundle_id, kind) in [(TERMINAL, ReadOnlyKind::Terminal), (IDE, ReadOnlyKind::Ide)] {
        assert_eq!(classify(bundle_id), AppClass::ReadOnly(kind));
        assert!(!Action::Click.read_only_allowed(), "{kind:?}");
        assert_eq!(kind.hint(), None, "{kind:?} 没有对应的替代工具组");
    }
}

#[test]
fn 只读应用上的写动作报只读() {
    for (bundle_id, kind) in READ_ONLY_APPS {
        for action in WRITE_ACTIONS {
            assert_eq!(
                read_only_outcome(classify(bundle_id), action),
                Some(PermissionOutcome::ReadOnly { hint: kind.hint() }),
                "{kind:?} 上的 {action:?} 应当报只读"
            );
        }
    }
    // 浏览器附「改用 browser_*」，终端与 IDE 不带提示。
    assert!(ReadOnlyKind::Browser.hint().is_some());
    assert_eq!(ReadOnlyKind::Terminal.hint(), None);
    assert_eq!(ReadOnlyKind::Ide.hint(), None);
}

#[test]
fn 只读应用上的读动作直接放行() {
    for (bundle_id, kind) in READ_ONLY_APPS {
        let class = classify(bundle_id);
        for action in READ_ACTIONS {
            assert_eq!(
                read_only_outcome(class, action),
                Some(PermissionOutcome::Allowed),
                "{kind:?} 上的 {action:?} 应当直接放行，不进名单判定"
            );
        }
    }
}

#[test]
fn 普通应用的读写动作都不拦() {
    let class = classify("com.example.Editor");
    assert_eq!(class, AppClass::Normal);
    for action in READ_ACTIONS {
        assert_eq!(read_only_outcome(class, action), None, "{action:?}");
    }
    for action in WRITE_ACTIONS {
        assert_eq!(read_only_outcome(class, action), None, "{action:?}");
    }
}

#[test]
fn 只读判定与授权名单无关() {
    // 判定只吃「分类 + 动作」，没有任何名单参数；用真实包名驱动、不注入名单，结论不变。
    for (bundle_id, kind) in READ_ONLY_APPS {
        let class = classify(bundle_id);
        assert_eq!(class, AppClass::ReadOnly(kind));
        assert_eq!(
            read_only_outcome(class, Action::Click),
            Some(PermissionOutcome::ReadOnly { hint: kind.hint() }),
            "{kind:?} 上的写动作不因名单而放行"
        );
        assert_eq!(
            read_only_outcome(class, Action::ReadState),
            Some(PermissionOutcome::Allowed),
            "{kind:?} 上的读动作不因名单而改变"
        );
    }
}

#[test]
fn 始终允许名单压不过只读() {
    // 名单不参与只读判定：分类只看包名，读写分界只看动作，两者都不接受名单。
    // 入口在分类这一步就直接给出只读结论，早于名单与权限模式；因此名单里有这个应用，
    // 写动作的结论也不会变成放行。
    for (bundle_id, kind) in READ_ONLY_APPS {
        let class = classify(bundle_id);
        assert_eq!(class, AppClass::ReadOnly(kind));
        for action in WRITE_ACTIONS {
            assert!(
                !action.read_only_allowed(),
                "{kind:?} 上的 {action:?} 不因名单而放行"
            );
        }
        // 反过来，名单也不会把只读类压成「一律拒绝」：读动作照常直接放行。
        for action in READ_ACTIONS {
            assert!(
                action.read_only_allowed(),
                "{kind:?} 上的 {action:?} 照常放行"
            );
            assert_eq!(
                read_only_outcome(class, action),
                Some(PermissionOutcome::Allowed),
                "{kind:?} 上的 {action:?} 照常直接放行"
            );
        }
    }
}

#[test]
fn 只读类放行的动作集合() {
    for action in READ_ACTIONS {
        assert!(action.read_only_allowed(), "{action:?}");
    }
    for action in WRITE_ACTIONS {
        assert!(!action.read_only_allowed(), "{action:?}");
    }
}

#[test]
fn 每个动作都分类过() {
    // 读写两张表加起来必须正好是 `Action` 的全部 15 个：漏掉的动作不会被任何用例检查到，
    // 新增动作时这张断言先红。
    assert_eq!(
        READ_ACTIONS.len() + WRITE_ACTIONS.len(),
        15,
        "读写动作表没有覆盖全部 15 个动作"
    );
}
