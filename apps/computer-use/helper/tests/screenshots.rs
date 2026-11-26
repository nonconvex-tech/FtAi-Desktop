//! 验收场景：取窗口状态并要截图（结果只有路径和尺寸，文件内容是这个窗口）、
//! 同一窗口连续截 6 张（只留最新 5 张），以及写文件失败。
//!
//! 走请求处理层，不经 socket。假系统的截图内容写明窗口号与第几张，读回文件就能核对。
//! 清空目录（启动、各种退出）要走服务端，在 `server.rs`、`restart.rs`、`binary.rs`。

mod common;

use common::*;
use cu_helper::service::Service;
use cu_protocol::{AppStateResult, ErrorCode};
use serde_json::json;
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime};

const OTHER_WINDOW: u32 = 12;

/// 文本编辑，两个窗口。
fn two_windows() -> FakeApp {
    app(
        TEXTEDIT,
        "文本编辑",
        501,
        vec![
            window(DOC_WINDOW, true, document_tree()),
            window(OTHER_WINDOW, false, document_tree()),
        ],
    )
}

fn service_and_dir() -> (Service<FakeSystem>, PathBuf) {
    let system = FakeSystem::new().with_app(two_windows());
    let dir = system.screenshot_dir.clone();
    (service(system), dir)
}

fn state_with_shot(service: &Service<FakeSystem>, window_id: u32) -> AppStateResult {
    result_of(&call(
        service,
        "app.state",
        Some(json!({ "bundle_id": TEXTEDIT, "window_id": window_id, "screenshot": {} })),
    ))
}

/// 截一张，返回路径。每张都核对：返回的路径在返回时必须存在。
fn shot_of(service: &Service<FakeSystem>, window_id: u32) -> PathBuf {
    let state = state_with_shot(service, window_id);
    assert!(state.screenshot_error.is_none(), "{state:?}");
    let path = PathBuf::from(state.screenshot.expect("要有截图").path);
    assert!(path.exists(), "返回的路径在返回时必须存在：{path:?}");
    path
}

fn shots_of(service: &Service<FakeSystem>, window_id: u32, count: usize) -> Vec<PathBuf> {
    (0..count).map(|_| shot_of(service, window_id)).collect()
}

/// 文件名里的数字段，按出现顺序。
fn numbers_in_name(path: &Path) -> Vec<u64> {
    path.file_stem()
        .expect("有文件名")
        .to_string_lossy()
        .split(|c: char| !c.is_ascii_digit())
        .filter(|part| !part.is_empty())
        .map(|part| part.parse().expect("是数字"))
        .collect()
}

#[test]
fn 截图结果只有路径和尺寸_文件内容就是这个窗口() {
    let (service, dir) = service_and_dir();
    let reply = call(
        &service,
        "app.state",
        Some(json!({ "bundle_id": TEXTEDIT, "screenshot": {} })),
    );

    let shot = &reply["result"]["screenshot"];
    let mut keys: Vec<&str> = shot
        .as_object()
        .unwrap_or_else(|| panic!("要有截图：{reply}"))
        .keys()
        .map(String::as_str)
        .collect();
    keys.sort_unstable();
    assert_eq!(keys, ["height", "path", "scale", "width"], "不再内联图像");

    let path = PathBuf::from(shot["path"].as_str().expect("路径是字符串"));
    assert!(path.is_absolute(), "{path:?}");
    assert_eq!(path.parent(), Some(dir.as_path()), "放在截图目录里");
    assert_eq!(
        std::fs::read(&path).expect("文件能打开"),
        fake_jpeg(DOC_WINDOW, 1)
    );

    // 换一个窗口：内容跟着窗口走。
    let other = shot_of(&service, OTHER_WINDOW);
    assert_eq!(
        std::fs::read(&other).expect("文件能打开"),
        fake_jpeg(OTHER_WINDOW, 2)
    );
}

#[test]
fn 文件名含窗口号和递增序号() {
    let (service, _dir) = service_and_dir();
    let mut last_seq = None;
    for window_id in [DOC_WINDOW, OTHER_WINDOW, DOC_WINDOW, DOC_WINDOW] {
        let numbers = numbers_in_name(&shot_of(&service, window_id));
        let (seq, rest) = numbers.split_last().expect("文件名里要有序号");
        assert!(rest.contains(&u64::from(window_id)), "{numbers:?}");
        if let Some(last) = last_seq {
            assert!(*seq > last, "序号要递增：{last} → {seq}");
        }
        last_seq = Some(*seq);
    }
}

#[test]
fn 同一窗口连续截_6_张只留最新_5_张_删掉的是最旧的() {
    let (service, dir) = service_and_dir();

    let first_five = shots_of(&service, DOC_WINDOW, 5);
    assert_eq!(files_in(&dir).len(), 5, "没到 5 张不删");
    assert!(first_five.iter().all(|path| path.exists()));

    let sixth = shot_of(&service, DOC_WINDOW);
    assert!(!first_five[0].exists(), "第 6 张时删最旧的那张");
    assert!(first_five[1..].iter().all(|path| path.exists()));
    assert!(sixth.exists());
    assert_eq!(files_in(&dir).len(), 5);

    // 留下的内容没有串：第 N 个路径里还是第 N 张。
    let kept = first_five[1..].iter().chain([&sixth]);
    for (shot, path) in (2u32..).zip(kept) {
        assert_eq!(
            std::fs::read(path).expect("文件能打开"),
            fake_jpeg(DOC_WINDOW, shot)
        );
    }
}

#[test]
fn 序号过十以后仍按数字判断新旧() {
    // 按文件名的字典序比，第 10 张会排在第 9 张前面，被当成旧的删掉。
    let (service, dir) = service_and_dir();
    let paths = shots_of(&service, DOC_WINDOW, 12);
    let (gone, kept) = paths.split_at(7);
    assert!(
        gone.iter().all(|path| !path.exists()),
        "{:?}",
        files_in(&dir)
    );
    assert!(
        kept.iter().all(|path| path.exists()),
        "{:?}",
        files_in(&dir)
    );
}

#[test]
fn 新旧按序号判断_不看修改时间() {
    let (service, _dir) = service_and_dir();
    let paths = shots_of(&service, DOC_WINDOW, 5);

    // 把修改时间倒过来：序号最旧的改成最新。
    let now = SystemTime::now();
    for (i, path) in paths.iter().enumerate() {
        let file = std::fs::OpenOptions::new()
            .write(true)
            .open(path)
            .expect("打开截图文件");
        file.set_modified(now - Duration::from_secs(60 * i as u64))
            .expect("改修改时间");
    }

    shot_of(&service, DOC_WINDOW);
    assert!(!paths[0].exists(), "序号最旧的要删，尽管它修改时间最新");
    assert!(paths[1..].iter().all(|path| path.exists()));
}

#[test]
fn 两个窗口的保留互不影响() {
    let (service, dir) = service_and_dir();

    let other = shots_of(&service, OTHER_WINDOW, 2);
    let doc = shots_of(&service, DOC_WINDOW, 6);
    assert!(!doc[0].exists(), "这个窗口超了 5 张");
    assert!(
        other.iter().all(|path| path.exists()),
        "别的窗口没到 5 张，不能被删"
    );
    assert_eq!(files_in(&dir).len(), 7);

    // 另一个窗口也超了：只删它自己最旧的。
    let more = shots_of(&service, OTHER_WINDOW, 4);
    assert!(!other[0].exists());
    assert!(other[1].exists());
    assert!(more.iter().all(|path| path.exists()));
    assert!(doc[1..].iter().all(|path| path.exists()));
    assert_eq!(files_in(&dir).len(), 10);
}

#[test]
fn 写文件失败走_screenshot_error_元素照常_挪开障碍后同一个服务能恢复() {
    let (service, dir) = service_and_dir();
    // 目录的位置被一个普通文件占了。
    std::fs::create_dir_all(dir.parent().expect("有上级目录")).expect("建上级目录");
    std::fs::write(&dir, b"not a directory").expect("占位");

    let state = state_with_shot(&service, DOC_WINDOW);
    assert_eq!(state.total_elements, 6, "截图失败不影响元素");
    assert!(state.screenshot.is_none());
    let error = state.screenshot_error.expect("截图一栏要写明错误");
    // 协议没有「写文件失败」的专门错误码，走现有的归类：截不到的情况都算窗口不可用。
    assert_eq!(error.code, ErrorCode::WindowUnavailable);

    std::fs::remove_file(&dir).expect("挪开障碍");
    let path = shot_of(&service, DOC_WINDOW);
    assert_eq!(path.parent(), Some(dir.as_path()));
}

#[test]
fn 上级路径不是目录时也走_screenshot_error() {
    let system = FakeSystem::new().with_app(two_windows());
    let scratch = system
        .screenshot_dir
        .parent()
        .expect("有上级目录")
        .to_path_buf();
    std::fs::create_dir_all(&scratch).expect("建上级目录");
    let blocker = scratch.join("blocker");
    std::fs::write(&blocker, b"not a directory").expect("占位");
    let service = service(system.with_screenshot_dir(blocker.join("shots")));

    let state = state_with_shot(&service, DOC_WINDOW);
    assert_eq!(state.total_elements, 6);
    assert!(state.screenshot.is_none());
    assert_eq!(
        state.screenshot_error.expect("要写明错误").code,
        ErrorCode::WindowUnavailable
    );
}

#[test]
fn 目录被系统清掉之后下一张照样写得进去() {
    // macOS 会定期清临时目录里久没人碰的东西；运行中目录没了不能让截图从此失败。
    let (service, dir) = service_and_dir();
    shots_of(&service, DOC_WINDOW, 5);
    std::fs::remove_dir_all(&dir).expect("删目录");

    let path = shot_of(&service, DOC_WINDOW);
    assert_eq!(files_in(&dir).len(), 1);

    // 记着的旧文件已经没了，删它们不算错；攒够之后照常只留 5 张。
    let more = shots_of(&service, DOC_WINDOW, 5);
    assert!(!path.exists());
    assert!(more.iter().all(|path| path.exists()));
    assert_eq!(files_in(&dir).len(), 5);
}

#[cfg(unix)]
mod permissions {
    use super::*;
    use std::os::unix::fs::PermissionsExt;

    fn mode(path: &Path) -> u32 {
        std::fs::metadata(path)
            .expect("读权限")
            .permissions()
            .mode()
            & 0o777
    }

    #[test]
    fn 目录与文件都只给本用户() {
        let (service, dir) = service_and_dir();
        let path = shot_of(&service, DOC_WINDOW);
        assert_eq!(mode(&dir), 0o700);
        assert_eq!(mode(&path), 0o600);
    }

    #[test]
    fn 目录已经存在且权限宽松时收回到只给本用户() {
        let (service, dir) = service_and_dir();
        std::fs::create_dir_all(&dir).expect("建目录");
        std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o755)).expect("放宽");

        shot_of(&service, DOC_WINDOW);
        assert_eq!(mode(&dir), 0o700);
    }
}
