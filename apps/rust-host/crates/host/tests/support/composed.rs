//! 宿主测试共用的组合：宿主真实的核心插件与配置（不带插件进程与导入器），钥匙串只在内存里，未登录。

use std::collections::BTreeMap;
use std::path::Path;
use std::sync::Arc;

use ftai_agent::remote::EngineConfig;
use ftai_framework::App;
use ftai_llm::routes::{LLM, ModelRoutes};
use ftai_plugin_credentials_keyring::HOST_KEYRING;
use ftai_plugin_credentials_keyring::keyring::{HostKeyring, KeyringEntry};
use ftai_remote::{REMOTE, Remote};
use futures::future::BoxFuture;

/// 测试里的钥匙串：只在内存里。
#[derive(Default)]
struct MemoryKeyring(std::sync::Mutex<BTreeMap<(String, String), String>>);

impl HostKeyring for MemoryKeyring {
    fn get(&self, entry: KeyringEntry) -> BoxFuture<'static, anyhow::Result<Option<String>>> {
        let value = self
            .0
            .lock()
            .unwrap()
            .get(&(entry.service, entry.account))
            .cloned();
        Box::pin(async move { Ok(value) })
    }

    fn set(&self, entry: KeyringEntry, value: String) -> BoxFuture<'static, anyhow::Result<()>> {
        self.0
            .lock()
            .unwrap()
            .insert((entry.service, entry.account), value);
        Box::pin(async { Ok(()) })
    }

    fn delete(&self, entry: KeyringEntry) -> BoxFuture<'static, anyhow::Result<bool>> {
        let removed = self
            .0
            .lock()
            .unwrap()
            .remove(&(entry.service, entry.account))
            .is_some();
        Box::pin(async move { Ok(removed) })
    }
}

pub async fn compose(
    paths: &ftai_host::Paths,
    workspace: &Path,
) -> (App, Arc<Remote>, Vec<&'static str>) {
    let app = App::new();
    let remote = Arc::new(Remote::default());
    app.context().provide(REMOTE, remote.clone()).unwrap();
    let client = Arc::new(ftai_plugin_host::ClientPlugins::default());
    client.publish(Default::default());
    app.context()
        .provide(ftai_plugin_host::CLIENT_PLUGINS, client)
        .unwrap();
    app.context()
        .provide(LLM, Arc::new(ModelRoutes::default()))
        .unwrap();
    app.context()
        .provide(
            HOST_KEYRING,
            Arc::new(MemoryKeyring::default()) as Arc<dyn HostKeyring>,
        )
        .unwrap();
    ftai_host::register_plugins(
        &app,
        EngineConfig {
            data_home: paths.data_home.clone(),
            agents_home: paths.agents_home.clone(),
            default_cwd: workspace.to_path_buf(),
            http: ftai_llm::http_client().unwrap(),
        },
    )
    .unwrap();
    let composition = ftai_host::composition(paths).unwrap();
    let names: Vec<&'static str> = composition.iter().map(|(name, _)| *name).collect();
    app.compose(&composition).unwrap();
    (app, remote, names)
}
