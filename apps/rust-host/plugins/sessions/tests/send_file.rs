//! `send_file`（由 0.12 的 `send-file.test.ts` 翻译）：路径的认法（与界面的 Markdown 本机图片一致），参数不合 schema 的拒绝，
//! 来源对话的限制，以及给模型与界面的结果格式。文件用临时目录里的真实文件。

use std::sync::Arc;

use ftai_agent::registry::ToolResult;
use ftai_ext::{AgentRef, ToolExecution};
use ftai_plugin_sessions::send_file::{
    PathRules, SEND_FILE_TOOL, resolve_local_path, send_file_tool,
};
use serde_json::json;

mod resolve_local_path {
    use super::*;

    #[test]
    fn posix_absolute_paths_host_less_file_urls_decoded_once_and_paths_relative_to_the_working_directory()
     {
        let posix = |source: &str, cwd: &str| resolve_local_path(source, cwd, PathRules::Posix);
        assert_eq!(posix("/a/./b/../c.png", "/w").as_deref(), Some("/a/c.png"));
        assert_eq!(
            posix("file:///a/%E5%9B%BE%20%E4%B8%80.png", "/w").as_deref(),
            Some("/a/图 一.png")
        );
        assert_eq!(posix(" out/r.md ", "/w").as_deref(), Some("/w/out/r.md"));
        assert_eq!(posix("../r.md", "/w/sub").as_deref(), Some("/w/r.md"));
    }

    #[test]
    fn windows_drive_paths_and_file_urls_with_drives_and_relative_paths_against_the_working_directory()
     {
        let windows = |source: &str| resolve_local_path(source, "D:\\w", PathRules::Windows);
        assert_eq!(windows("C:/a/b.png").as_deref(), Some("C:\\a\\b.png"));
        assert_eq!(
            windows("file:///C:/a/b.png").as_deref(),
            Some("C:\\a\\b.png")
        );
        assert_eq!(windows("out\\r.md").as_deref(), Some("D:\\w\\out\\r.md"));
    }

    #[test]
    fn urls_network_shares_host_file_urls_and_the_other_platforms_spellings_are_refused() {
        for source in [
            "https://a.com/x.png",
            "//a.com/x.png",
            "\\\\host\\share\\x.png",
            "file://host/x.png",
            "ftp://a/x",
            "",
            "file:///a/%E0%A4%A",
        ] {
            assert_eq!(
                resolve_local_path(source, "/w", PathRules::Posix),
                None,
                "{source}"
            );
        }
        assert_eq!(
            resolve_local_path("file:///C:/a.png", "/w", PathRules::Posix),
            None
        );
        assert_eq!(
            resolve_local_path("/a/b.png", "D:\\w", PathRules::Windows),
            None
        );
        assert_eq!(
            resolve_local_path("file:///a/b.png", "D:\\w", PathRules::Windows),
            None
        );
    }
}

mod send_file {
    use super::*;

    struct Fixture {
        root: tempfile::TempDir,
    }

    fn fixture() -> Fixture {
        let root = tempfile::tempdir().unwrap();
        std::fs::write(root.path().join("图.PNG"), [1, 2, 3]).unwrap();
        std::fs::write(root.path().join("report.md"), "# hi").unwrap();
        std::fs::create_dir(root.path().join("dir")).unwrap();
        // 符号链接只在 Unix 上建（Windows 需要开发者模式）
        #[cfg(unix)]
        std::os::unix::fs::symlink(root.path().join("report.md"), root.path().join("link.md"))
            .unwrap();
        Fixture { root }
    }

    impl Fixture {
        fn path(&self, name: &str) -> String {
            self.root.path().join(name).to_string_lossy().into_owned()
        }

        async fn execute(&self, arguments: serde_json::Value, refusal: Option<&str>) -> ToolResult {
            let refusal = refusal.map(str::to_owned);
            let tool = send_file_tool(Arc::new(move |_| refusal.clone()));
            let exec = ToolExecution {
                root_call_id: None,
                token: "t1".into(),
                call_id: "c1".into(),
                name: SEND_FILE_TOOL.into(),
                arguments: arguments.to_string(),
                agent: AgentRef {
                    id: "source".into(),
                    cwd: None,
                },
                model: None,
            };
            tool.executor
                .execute(exec, self.root.path().to_path_buf())
                .await
        }
    }

    #[tokio::test]
    async fn paths_kinds_and_sizes_are_sent_with_relative_paths_against_the_working_directory() {
        let h = fixture();
        let mut paths = vec!["图.PNG".to_owned(), h.path("report.md")];
        let mut expected = vec![
            json!({ "path": h.path("图.PNG"), "kind": "image", "size": 3 }),
            json!({ "path": h.path("report.md"), "kind": "file", "size": 4 }),
        ];
        if cfg!(unix) {
            // 符号链接指向普通文件即可
            paths.push(format!("file://{}", h.path("link.md")));
            expected.push(json!({ "path": h.path("link.md"), "kind": "file", "size": 4 }));
        }
        let outcome = h
            .execute(json!({ "paths": paths, "caption": "结果" }), None)
            .await;
        assert_eq!(outcome.error, None, "{}", outcome.text());
        assert_eq!(
            serde_json::from_str::<serde_json::Value>(&outcome.text()).unwrap(),
            json!({ "status": "ok", "files": expected })
        );
    }

    #[tokio::test]
    async fn schema_violations_return_invalid_args() {
        let h = fixture();
        for bad in [
            json!({}),
            json!({ "paths": "report.md" }),
            json!({ "paths": [123] }),
            json!({ "paths": ["report.md"], "caption": 42 }),
        ] {
            let outcome = h.execute(bad.clone(), None).await;
            assert!(outcome.is_error, "{bad}");
            assert_eq!(
                outcome
                    .error
                    .as_ref()
                    .map(|error| (error.name.as_str(), error.code.as_str())),
                Some(("ToolArgsError", "INVALID_ARGS")),
                "{bad}"
            );
        }
        // 非法 JSON 同样按 ToolArgsError / INVALID_ARGS 拒绝
        let tool = send_file_tool(Arc::new(|_| None));
        let malformed = tool
            .executor
            .execute(
                ToolExecution {
                    root_call_id: None,
                    token: "t-bad".into(),
                    call_id: "c-bad".into(),
                    name: SEND_FILE_TOOL.into(),
                    arguments: "{not json".into(),
                    agent: AgentRef {
                        id: "source".into(),
                        cwd: None,
                    },
                    model: None,
                },
                h.root.path().to_path_buf(),
            )
            .await;
        assert_eq!(
            malformed
                .error
                .as_ref()
                .map(|error| (error.name.as_str(), error.code.as_str())),
            Some(("ToolArgsError", "INVALID_ARGS"))
        );
    }

    #[tokio::test]
    async fn a_source_chat_that_cannot_send_files_is_refused() {
        let h = fixture();
        let outcome = h
            .execute(
                json!({ "paths": ["report.md"] }),
                Some("send_file is not available to sub-agents"),
            )
            .await;
        assert_eq!(
            outcome.text(),
            "Error: send_file is not available to sub-agents"
        );
        assert!(outcome.is_error);
    }
}
