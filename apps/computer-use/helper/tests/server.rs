//! 截图目录的位置：由 socket 文件名派生，开发版与正式版互不干扰。
#![cfg(target_os = "macos")]

use cu_helper::config::screenshot_dir_for;
use std::path::Path;

#[test]
fn 截图目录名由_socket_文件名派生_开发版与正式版互不干扰() {
    assert_eq!(
        screenshot_dir_for(Path::new("/tmp/x/ftai-cu.sock")),
        Path::new("/tmp/x/ftai-cu-screenshots")
    );
    assert_eq!(
        screenshot_dir_for(Path::new("/tmp/x/ftai-cu-dev.sock")),
        Path::new("/tmp/x/ftai-cu-dev-screenshots")
    );
    // 带 `--socket` 拉起的实例跟着自己的 socket 走，不碰默认目录。
    assert_eq!(
        screenshot_dir_for(Path::new("/tmp/y/s.sock")),
        Path::new("/tmp/y/s-screenshots")
    );
}
