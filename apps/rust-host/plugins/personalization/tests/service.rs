//! 插件一层：工具注册表与宿主协议加本插件。默认没有风格段、不写文件；个人说明读写宿主数据目录的 AGENTS.md。

use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use ftai_agent::registry::{Assemble, TOOLS, ToolRegistry};
use ftai_framework::{App, PluginStatus};
use ftai_remote::{REMOTE, Remote, serve_connection};
use ftai_session::Event;
use serde_json::{Value, json};
use tokio::sync::mpsc;

struct Lines(mpsc::UnboundedReceiver<String>);

impl futures::Stream for Lines {
    type Item = String;
    fn poll_next(
        mut self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
    ) -> std::task::Poll<Option<String>> {
        self.0.poll_recv(cx)
    }
}

struct Client {
    next_id: u64,
    to_host: mpsc::UnboundedSender<String>,
    from_host: mpsc::UnboundedReceiver<String>,
}

impl Client {
    fn connect(remote: Arc<Remote>) -> Client {
        let (to_host, incoming) = mpsc::unbounded_channel();
        let (outgoing, from_host) = mpsc::unbounded_channel();
        tokio::spawn(serve_connection(remote, Lines(incoming), outgoing));
        Client {
            next_id: 1,
            to_host,
            from_host,
        }
    }

    async fn call(&mut self, method: &str, params: Value) -> Result<Value, Value> {
        let id = self.next_id;
        self.next_id += 1;
        self.to_host
            .send(json!({ "id": id, "method": method, "params": params }).to_string())
            .unwrap();
        let frame = tokio::time::timeout(Duration::from_secs(5), self.from_host.recv())
            .await
            .unwrap()
            .unwrap();
        let frame: Value = serde_json::from_str(&frame).unwrap();
        match frame.get("error") {
            Some(error) => Err(error.clone()),
            None => Ok(frame["result"].clone()),
        }
    }
}

struct Harness {
    _app: App,
    registry: Arc<ToolRegistry>,
    client: Client,
}

async fn harness(host_home: &std::path::Path, agents_home: &std::path::Path) -> Harness {
    let app = App::new();
    let registry = Arc::new(ToolRegistry::default());
    let remote = Arc::new(Remote::default());
    app.context().provide(TOOLS, registry.clone()).unwrap();
    app.context().provide(REMOTE, remote.clone()).unwrap();
    app.register(ftai_plugin_personalization::plugin()).unwrap();
    app.compose(&[(
        "personalization",
        json!({ "hostHome": host_home, "agentsHome": agents_home }),
    )])
    .unwrap();
    assert_eq!(
        app.settled("personalization").await.unwrap(),
        PluginStatus::Active
    );
    Harness {
        _app: app,
        registry,
        client: Client::connect(remote),
    }
}

struct Dirs {
    _root: tempfile::TempDir,
    host: PathBuf,
    agents: PathBuf,
}

fn dirs() -> Dirs {
    let root = tempfile::tempdir().unwrap();
    let host = root.path().join("host");
    let agents = root.path().join("agents");
    std::fs::create_dir_all(&host).unwrap();
    std::fs::create_dir_all(&agents).unwrap();
    Dirs {
        _root: root,
        host,
        agents,
    }
}

impl Harness {
    fn prompt(&self, events: &[Event]) -> String {
        let input = Assemble {
            session_id: "s1",
            cwd: std::path::Path::new("/w"),
            events,
            tools: &[],
            deferred: &[],
        };
        self.registry.system_prompt(&input)
    }
}

#[tokio::test]
async fn defaults_add_no_style_and_write_nothing() {
    let dirs = dirs();
    let mut h = harness(&dirs.host, &dirs.agents).await;
    assert_eq!(
        h.client.call("ftaiPersonalization.get", json!(null)).await,
        Ok(json!({
            "baseStyle": "default",
            "warmth": "default",
            "enthusiasm": "default",
            "headersAndLists": "default",
            "emoji": "default",
            "gitCommitAttribution": true,
        }))
    );
    assert_eq!(h.prompt(&[]), "");
    assert!(!dirs.host.join("personalization.json").exists());
}

#[tokio::test]
async fn git_attribution_follows_live_settings_and_survives_reload() {
    let dirs = dirs();
    let path = dirs.host.join("personalization.json");
    std::fs::write(&path, r#"{"warmth":"more"}"#).unwrap();
    let mut h = harness(&dirs.host, &dirs.agents).await;
    let trailer = h._app.context().get(ftai_ext::GIT_COMMIT_TRAILER).unwrap();
    // 只检查运行环境里的 Git 尾注，不锁定给模型的说明文字。
    let agent_trailers = || {
        h.registry
            .contexts(&Assemble {
                session_id: "s1",
                cwd: &dirs.host,
                events: &[],
                tools: &[],
                deferred: &[],
            })
            .iter()
            .flat_map(|section| section.text.lines())
            .filter(|line| line.starts_with("Co-Authored-By:"))
            .map(str::to_owned)
            .collect::<Vec<_>>()
    };
    let mut settings = h
        .client
        .call("ftaiPersonalization.get", json!(null))
        .await
        .unwrap();
    assert_eq!(settings["gitCommitAttribution"], true);
    assert_eq!(
        trailer("fix").as_deref(),
        Some("Co-Authored-By: FtAi Desktop <no-reply@ftai.chat>")
    );
    for enabled in [false, true] {
        settings["gitCommitAttribution"] = enabled.into();
        h.client
            .call("ftaiPersonalization.set", json!({ "settings": settings }))
            .await
            .unwrap();
        let saved = ftai_plugin_personalization::settings::read_settings(&path).unwrap();
        assert_eq!(saved.git_commit_attribution, enabled);
        assert_eq!(
            saved.warmth,
            ftai_plugin_personalization::settings::TraitLevel::More
        );
        let direct = trailer("fix");
        assert_eq!(direct.is_some(), enabled);
        assert_eq!(agent_trailers(), direct.into_iter().collect::<Vec<_>>());
    }
}

#[tokio::test]
async fn custom_instructions_edit_the_host_agents_file() {
    let dirs = dirs();
    let mut h = harness(&dirs.host, &dirs.agents).await;
    let file = dirs.host.join("AGENTS.md");
    let path = file.to_string_lossy().into_owned();
    assert_eq!(
        h.client
            .call("ftaiPersonalization.instructions", json!(null))
            .await,
        Ok(json!({ "path": path, "content": "", "maxChars": 8000 }))
    );

    let saved = h
        .client
        .call(
            "ftaiPersonalization.setInstructions",
            json!({ "content": "用中文回答。\n" }),
        )
        .await
        .unwrap();
    assert_eq!(saved["content"], "用中文回答。\n");
    assert_eq!(std::fs::read_to_string(&file).unwrap(), "用中文回答。\n");

    // 共享目录里有内容的 AGENTS.md 也会生效：给出它的路径
    std::fs::write(dirs.agents.join("AGENTS.md"), "shared\n").unwrap();
    let read = h
        .client
        .call("ftaiPersonalization.instructions", json!(null))
        .await
        .unwrap();
    assert_eq!(
        read["sharedPath"],
        dirs.agents.join("AGENTS.md").to_string_lossy().as_ref()
    );

    // 超过 8000 个字符：拒绝，文件不变（按字符计，不按字节）
    let error = h
        .client
        .call(
            "ftaiPersonalization.setInstructions",
            json!({ "content": "字".repeat(8001) }),
        )
        .await
        .unwrap_err();
    assert_eq!(error["code"], "ftai-personalization/instructions-too-long");
    assert_eq!(error["details"]["maxChars"], 8000);
    assert_eq!(std::fs::read_to_string(&file).unwrap(), "用中文回答。\n");
    h.client
        .call(
            "ftaiPersonalization.setInstructions",
            json!({ "content": "字".repeat(8000) }),
        )
        .await
        .unwrap();

    // 清空即删除文件
    let cleared = h
        .client
        .call(
            "ftaiPersonalization.setInstructions",
            json!({ "content": "  \n" }),
        )
        .await
        .unwrap();
    assert_eq!(cleared["content"], "");
    assert!(!file.exists());
}

#[cfg(unix)]
#[tokio::test]
async fn custom_instructions_read_through_links_but_never_replace_them() {
    let dirs = dirs();
    let target = dirs.agents.join("mine.md");
    std::fs::write(&target, "linked\n").unwrap();
    std::os::unix::fs::symlink(&target, dirs.host.join("AGENTS.md")).unwrap();
    let mut h = harness(&dirs.host, &dirs.agents).await;
    let read = h
        .client
        .call("ftaiPersonalization.instructions", json!(null))
        .await
        .unwrap();
    assert_eq!(read["content"], "linked\n");
    let error = h
        .client
        .call(
            "ftaiPersonalization.setInstructions",
            json!({ "content": "new\n" }),
        )
        .await
        .unwrap_err();
    assert_eq!(error["code"], "ftai-personalization/instructions-not-file");
    assert_eq!(std::fs::read_to_string(&target).unwrap(), "linked\n");
}
