//! 宿主重发判定：请求走到哪一步失败了，能不能重连、重发一次，动作可能已经生效没有。
//!
//! 这是防止同一个动作做两遍的安全判定，单独成模块、直接测判定函数。

use cu_protocol::Method;

use crate::helper::Delivery;

/// 这个调用会不会改界面（含切前台、动剪贴板与真实光标）：会的话，写出去之后没等到回复就不能再发一次。
///
/// 一个个写全、不给默认分支：新加的方法要在这里定下来，漏了就可能把同一个动作做两遍。
pub(crate) fn changes_ui(method: Method) -> bool {
    match method {
        Method::AppRestoreWindow
        | Method::AppClick
        | Method::AppPerformAction
        | Method::AppSetValue
        | Method::AppTypeText
        | Method::AppScroll
        | Method::AppPressKey
        | Method::AppDrag
        | Method::AppMenu
        | Method::AppHover
        | Method::AppPaste
        | Method::AppFocus
        // 申请权限会弹出系统的询问：再发一次就再弹一次，用户看得到。
        | Method::PermissionsRequest => true,
        // 光标的显示与隐藏只画在屏幕上、重复做结果一样。
        Method::Hello
        | Method::PermissionsStatus
        | Method::AppsList
        | Method::AppWindows
        | Method::AppState
        | Method::AppFind
        | Method::AppIcon
        | Method::CursorShow
        | Method::CursorHide
        | Method::ViewStream
        | Method::ViewWatch => false,
    }
}

/// 请求走到这一步失败了，能不能重连、重发一次。
pub(crate) fn resendable(method: Method, delivery: Delivery) -> bool {
    match delivery {
        Delivery::NotSent => true,
        Delivery::Lost => !changes_ui(method),
        Delivery::TimedOut | Delivery::Answered => false,
    }
}

/// 请求走到这一步失败了，动作可能已经生效。
pub(crate) fn may_have_happened(method: Method, delivery: Delivery) -> bool {
    match delivery {
        Delivery::TimedOut => true,
        Delivery::Lost => changes_ui(method),
        Delivery::NotSent | Delivery::Answered => false,
    }
}

#[cfg(test)]
mod tests {
    //! `changes_ui` 没有默认分支，新方法漏归类编译不过；这里只测按投递进度的重发判定。

    use super::*;

    #[test]
    fn 写出去后断线_会改界面的不重发且算可能已经生效_只读的重发一次() {
        assert!(!resendable(Method::AppClick, Delivery::Lost));
        assert!(may_have_happened(Method::AppClick, Delivery::Lost));
        assert!(resendable(Method::AppState, Delivery::Lost));
        assert!(!may_have_happened(Method::AppState, Delivery::Lost));
    }

    #[test]
    fn 没送到都重发_等回复超时与已经回了错误都不重发() {
        for method in Method::ALL {
            assert!(resendable(method, Delivery::NotSent), "{method:?}");
            assert!(!may_have_happened(method, Delivery::NotSent), "{method:?}");
            assert!(!resendable(method, Delivery::TimedOut), "{method:?}");
            assert!(may_have_happened(method, Delivery::TimedOut), "{method:?}");
            assert!(!resendable(method, Delivery::Answered), "{method:?}");
            assert!(!may_have_happened(method, Delivery::Answered), "{method:?}");
        }
    }
}
