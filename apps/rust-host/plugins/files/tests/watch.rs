//! 监听的参数校验（由 0.12 的 `packages/plugins/files/tests/watch.test.ts` 翻译）。

use std::time::Duration;

use ftai_plugin_files::types::WatchTarget;
use ftai_plugin_files::watch::watch_paths;

const DEBOUNCE: Duration = Duration::from_millis(50);

#[test]
fn relative_paths_are_errors() {
    let error = watch_paths(
        &[WatchTarget {
            path: "relative".into(),
            recursive: false,
        }],
        DEBOUNCE,
    )
    .err()
    .unwrap();
    assert_eq!(error.code, "ftai-files/invalid-path");
}
