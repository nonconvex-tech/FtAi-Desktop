//! 15 个 `computer_*` 工具的名字与分类。
//!
//! 名字就是模型看到的工具名，改了要同时改工具定义与契约测试。

/// 全部工具，也是注册给模型的顺序。
pub const NAMES: [&str; 15] = [
    "computer_list_apps",
    "computer_list_windows",
    "computer_get_app_state",
    "computer_find",
    "computer_restore_window",
    "computer_click",
    "computer_type_text",
    "computer_press_key",
    "computer_set_value",
    "computer_perform_action",
    "computer_menu",
    "computer_scroll",
    "computer_paste",
    "computer_hover",
    "computer_drag",
];

/// 不需要授权、不占用的那个。
pub const FREE: &str = "computer_list_apps";

/// 要授权、不占用的那个。
pub const PERMISSION_ONLY: &str = "computer_list_windows";
