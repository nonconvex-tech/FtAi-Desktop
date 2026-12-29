//! 界面插件的启动图（docs/architecture.md 的「前端接入与界面插件启动图」）：TS 插件清单里启用且有界面一半的插件，每个一行。
//! 页面的启动壳（packages/client/shell）经主进程转发的 `/client/events` 取得它。
//!
//! - 应用自己与一方插件的产物是随应用分发的静态文件，由主进程直接提供，这里只说启用了哪些一方插件；
//! - 用户装的插件另给产物的地址，经 `/client/<包名>/<文件>` 取（宿主协议的 HTTP，crates/host 的 server.rs）。行 id 是包名
//!   （SDK 的 Vite 预设写进产物的 id）；revision 是产物内容的哈希：预设只打一个文件，内容哈希足够，跨宿主重启不变，
//!   内容没变的重建也不换代；
//! - 插件清单变了（装卸、开关）时重算；开发版另外定时重算，界面一半重建后页面就地换上。

use std::collections::{BTreeMap, HashMap};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::SystemTime;

use ftai_framework::ServiceKey;
use ftai_plugin_packages::{ClientHalf, client_half};
use parking_lot::Mutex;
use serde::Serialize;
use serde_json::Value;
use sha2::{Digest, Sha256};
use tokio::sync::watch;

use crate::TsPlugin;

pub const CLIENT_PLUGINS: ServiceKey<ClientPlugins> = ServiceKey::new("clientPlugins");

/// 产物读不到时的 revision：行照样给出，取产物时 404，启动壳把它报为激活失败；开发版里产物出现后换成内容的哈希。
const MISSING: &str = "missing";

#[derive(Debug, Clone, Default, PartialEq, Serialize)]
pub struct ClientGraph {
    pub rows: Vec<ClientRow>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct ClientRow {
    pub id: String,
    /// 随应用分发的插件：产物不归宿主管。
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub bundled: bool,
    #[serde(flatten)]
    pub installed: Option<InstalledClient>,
}

impl ClientRow {
    /// 产物的 revision；随应用分发的插件没有。
    pub fn rev(&self) -> Option<&str> {
        Some(&self.installed.as_ref()?.rev)
    }
}

/// 用户装的插件的产物。
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct InstalledClient {
    /// 相对页面的地址：`client/<包名>/<文件>?rev=<revision>`。
    pub url: String,
    pub rev: String,
    /// 引用的其他行（如 `@ftai/client-app`）。
    pub external: Vec<String>,
    #[serde(skip)]
    entry: PathBuf,
}

/// 包里给界面的部分：界面一半与「功能」页的显示信息。不交给插件进程。
#[derive(Debug, Clone, Default, PartialEq)]
pub struct PluginUi {
    pub client: Option<ClientHalf>,
    /// 「功能」页的名称与说明，按小写的语言 id（包里 `locale/<语言>.json` 的 `meta`，同 0.12 插件管理给的形状）。
    pub title: Option<BTreeMap<String, String>>,
    pub description: Option<BTreeMap<String, String>>,
    /// 插件说明自己的数据是什么（`meta.data`，如「你的设计与项目」），卸载确认问要不要一起删时用。
    pub data_label: Option<BTreeMap<String, String>>,
    /// 开启前要用户确认的几条说明（`meta.enableNotice`，字符串数组）：在「功能与插件」页打开它时由应用弹出，确认了才启用。
    /// 关着的插件没有加载界面一半，说明只能写在包里。
    pub enable_notice: Option<BTreeMap<String, Vec<String>>>,
    /// 停用前确认框的正文（`meta.disableNotice`，字符串）：有它的一方功能在「功能与插件」页用红色「停用」按钮并先确认，
    /// 没有的照旧是开关。写在包里是为了和开启说明同处，文案随插件走。
    pub disable_notice: Option<BTreeMap<String, String>>,
}

impl PluginUi {
    /// 读包目录里的 package.json 与 `locale/*.json`。界面一半写错时报错；显示信息读不懂的语言跳过。
    pub fn read(dir: &Path, manifest: &Value) -> anyhow::Result<PluginUi> {
        let mut title = BTreeMap::new();
        let mut description = BTreeMap::new();
        let mut data_label = BTreeMap::new();
        let mut enable_notice = BTreeMap::new();
        let mut disable_notice = BTreeMap::new();
        if let Ok(entries) = std::fs::read_dir(dir.join("locale")) {
            for entry in entries.flatten() {
                let path = entry.path();
                if path.extension().and_then(|ext| ext.to_str()) != Some("json") {
                    continue;
                }
                let Some(lang) = path.file_stem().and_then(|stem| stem.to_str()) else {
                    continue;
                };
                let Some(meta) = std::fs::read(&path)
                    .ok()
                    .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok())
                    .and_then(|locale| locale.get("meta").cloned())
                else {
                    continue;
                };
                let lang = lang.to_lowercase();
                if let Some(text) = meta.get("title").and_then(Value::as_str) {
                    title.insert(lang.clone(), text.to_owned());
                }
                if let Some(text) = meta.get("description").and_then(Value::as_str) {
                    description.insert(lang.clone(), text.to_owned());
                }
                if let Some(text) = meta.get("data").and_then(Value::as_str) {
                    data_label.insert(lang.clone(), text.to_owned());
                }
                if let Some(text) = meta.get("disableNotice").and_then(Value::as_str) {
                    disable_notice.insert(lang.clone(), text.to_owned());
                }
                // 只认非空的字符串数组，写错了当没有：宁可不弹，也不弹出空的确认框
                let points: Option<Vec<String>> = meta
                    .get("enableNotice")
                    .and_then(Value::as_array)
                    .and_then(|items| {
                        items
                            .iter()
                            .map(|item| item.as_str().map(str::to_owned))
                            .collect()
                    });
                if let Some(points) = points.filter(|points| !points.is_empty()) {
                    enable_notice.insert(lang, points);
                }
            }
        }
        Ok(PluginUi {
            client: client_half(dir, manifest)?,
            title: (!title.is_empty()).then_some(title),
            description: (!description.is_empty()).then_some(description),
            data_label: (!data_label.is_empty()).then_some(data_label),
            enable_notice: (!enable_notice.is_empty()).then_some(enable_notice),
            disable_notice: (!disable_notice.is_empty()).then_some(disable_notice),
        })
    }
}

/// 一个产物文件。
pub struct ClientFile {
    pub body: Vec<u8>,
    pub content_type: &'static str,
}

/// 文件状态：修改时间与大小都没变时不重读内容。
type Stamp = (Option<SystemTime>, u64);

/// 界面插件的启动图。宿主在组合之前提供它（宿主协议的 HTTP 随时要读），TS 插件进程的监管者按插件清单给出图；
/// 宿主不带 TS 插件进程时给出空图。
pub struct ClientPlugins {
    /// 还没给出时为 None：页面要等到第一份图才对账，不先起一半。
    graph: watch::Sender<Option<Arc<ClientGraph>>>,
    stamps: Mutex<HashMap<PathBuf, (Stamp, String)>>,
}

impl Default for ClientPlugins {
    fn default() -> ClientPlugins {
        ClientPlugins {
            graph: watch::channel(None).0,
            stamps: Mutex::new(HashMap::new()),
        }
    }
}

fn revision(body: &[u8]) -> String {
    Sha256::digest(body)
        .iter()
        .take(8)
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

fn file_name(entry: &Path) -> String {
    entry
        .file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .unwrap_or_default()
}

impl ClientPlugins {
    /// 订阅图：先是当前的（可能还没有），之后每次变化。
    pub fn watch(&self) -> watch::Receiver<Option<Arc<ClientGraph>>> {
        self.graph.subscribe()
    }

    pub fn graph(&self) -> Option<Arc<ClientGraph>> {
        self.graph.borrow().clone()
    }

    /// 给出图；与当前的相同时不通知订阅方。
    pub fn publish(&self, graph: ClientGraph) {
        self.graph.send_if_modified(|current| {
            if current.as_deref() == Some(&graph) {
                return false;
            }
            *current = Some(Arc::new(graph));
            true
        });
    }

    /// 按插件清单给出图：启用且有界面一半的插件，按清单的顺序。
    pub fn publish_plugins<'a>(&self, plugins: impl IntoIterator<Item = &'a TsPlugin>) {
        self.publish_rows(plugins, false);
    }

    /// 同 [`Self::publish_plugins`]，但已装的插件已经在图里的行原样留着，不看文件：它们的文件可能正被替换。
    pub(crate) fn publish_keeping_installed<'a>(
        &self,
        plugins: impl IntoIterator<Item = &'a TsPlugin>,
    ) {
        self.publish_rows(plugins, true);
    }

    fn publish_rows<'a>(
        &self,
        plugins: impl IntoIterator<Item = &'a TsPlugin>,
        keep_installed: bool,
    ) {
        let current = self.graph();
        let rows = plugins
            .into_iter()
            // 常驻行用户关掉时界面一半还在（功能页由应用画关闭的样子），只在远程停用时撤下
            .filter(|plugin| plugin.present())
            .filter_map(|plugin| {
                let client = plugin.ui.client.as_ref()?;
                if plugin.first_party {
                    return Some(ClientRow {
                        id: plugin.name.clone(),
                        bundled: true,
                        installed: None,
                    });
                }
                if keep_installed
                    && let Some(row) = current
                        .iter()
                        .flat_map(|graph| &graph.rows)
                        .find(|row| row.id == plugin.name)
                {
                    return Some(row.clone());
                }
                let rev = self.revision_of(&client.entry);
                Some(ClientRow {
                    id: plugin.name.clone(),
                    bundled: false,
                    installed: Some(InstalledClient {
                        url: format!(
                            "client/{}/{}?rev={rev}",
                            plugin.name,
                            file_name(&client.entry)
                        ),
                        rev,
                        external: client.external.clone(),
                        entry: client.entry.clone(),
                    }),
                })
            })
            .collect();
        self.publish(ClientGraph { rows });
    }

    /// 产物的 revision：文件状态没变时用上次算的，变了才重读。
    fn revision_of(&self, entry: &Path) -> String {
        let Ok(metadata) = std::fs::metadata(entry) else {
            self.stamps.lock().remove(entry);
            return MISSING.to_owned();
        };
        let stamp = (metadata.modified().ok(), metadata.len());
        if let Some((known, rev)) = self.stamps.lock().get(entry)
            && *known == stamp
        {
            return rev.clone();
        }
        let rev = match std::fs::read(entry) {
            Ok(body) => revision(&body),
            Err(_) => return MISSING.to_owned(),
        };
        self.stamps
            .lock()
            .insert(entry.to_path_buf(), (stamp, rev.clone()));
        rev
    }

    /// 用户装的一个插件的产物（`file` 是入口的文件名）或它的 source map（入口文件名加 `.map`）。给了 `rev` 而与产物当前的内容
    /// 对不上时为 None：页面拿着旧图来取，宿主不拿新内容冒充旧版本，启动壳保留正在运行的、等下一份图。
    pub fn file(&self, id: &str, file: &str, rev: Option<&str>) -> Option<ClientFile> {
        let graph = self.graph()?;
        let row = graph.rows.iter().find(|row| row.id == id)?;
        let installed = row.installed.as_ref()?;
        let name = file_name(&installed.entry);
        if file == name {
            let body = std::fs::read(&installed.entry).ok()?;
            if rev.is_some_and(|rev| rev != revision(&body)) {
                return None;
            }
            return Some(ClientFile {
                body,
                content_type: "text/javascript; charset=utf-8",
            });
        }
        if file.strip_suffix(".map") == Some(name.as_str()) {
            let mut map = installed.entry.clone().into_os_string();
            map.push(".map");
            return Some(ClientFile {
                body: std::fs::read(map).ok()?,
                content_type: "application/json; charset=utf-8",
            });
        }
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn plugin(name: &str, entry: &Path, first_party: bool) -> TsPlugin {
        TsPlugin {
            name: name.into(),
            entry: None,
            config: Value::Null,
            rows: Vec::new(),
            first_party,
            capabilities: None,
            disabled: false,
            version: None,
            ui: PluginUi {
                client: Some(ClientHalf {
                    entry: entry.to_path_buf(),
                    external: vec!["@ftai/client-app".into()],
                }),
                ..PluginUi::default()
            },
            core: Vec::new(),
            always_on: false,
            gated: false,
            requires_account: false,
            resident: false,
            withdrawn: false,
        }
    }

    fn rows(client: &ClientPlugins) -> Vec<ClientRow> {
        client.graph().unwrap().rows.clone()
    }

    #[test]
    fn rows_follow_the_plugin_list_and_the_bundle_content() {
        let dir = tempfile::tempdir().unwrap();
        // 随应用分发的：产物不归宿主管，不在也照样给出
        let first = dir.path().join("first/lib/client.js");
        let third = dir.path().join("third/lib/client.js");
        std::fs::create_dir_all(third.parent().unwrap()).unwrap();
        std::fs::write(&third, "v1").unwrap();
        let client = ClientPlugins::default();
        assert!(
            client.graph().is_none(),
            "no graph before the plugin list is known"
        );

        let mut disabled = plugin("@x/off", &first, true);
        disabled.disabled = true;
        let mut no_client = plugin("@x/host-only", &first, true);
        no_client.ui.client = None;
        let mut plugins = vec![
            plugin("@ftai/plugin-first", &first, true),
            plugin("third", &third, false),
            disabled,
            no_client,
        ];
        client.publish_plugins(&plugins);
        let graph = rows(&client);
        let rev = revision(b"v1");
        assert_eq!(rev.len(), 16);
        assert_eq!(
            serde_json::to_value(&graph).unwrap(),
            serde_json::json!([
                { "id": "@ftai/plugin-first", "bundled": true },
                {
                    "id": "third",
                    "url": format!("client/third/client.js?rev={rev}"),
                    "rev": rev,
                    "external": ["@ftai/client-app"],
                },
            ])
        );

        // 内容没变的重写不换代、不通知；内容变了才换
        let mut graphs = client.watch();
        graphs.borrow_and_update();
        std::fs::write(&third, "v1").unwrap();
        client.publish_plugins(&plugins);
        assert!(!graphs.has_changed().unwrap());
        std::fs::write(&third, "v2 longer").unwrap();
        client.publish_plugins(&plugins);
        assert!(graphs.has_changed().unwrap());
        assert_eq!(rows(&client)[1].rev(), Some(&*revision(b"v2 longer")));

        // 产物不在时行照样给出，取产物时 404
        std::fs::remove_file(&third).unwrap();
        client.publish_plugins(&plugins);
        assert_eq!(rows(&client)[1].rev(), Some(MISSING));
        assert!(client.file("third", "client.js", None).is_none());

        // 停用即去掉
        for plugin in &mut plugins {
            plugin.disabled = true;
        }
        client.publish_plugins(&plugins);
        assert!(rows(&client).is_empty());
    }

    #[test]
    fn files_are_the_declared_bundle_and_its_map_at_the_current_revision() {
        let dir = tempfile::tempdir().unwrap();
        let entry = dir.path().join("client.js");
        std::fs::write(&entry, "bundle").unwrap();
        std::fs::write(dir.path().join("client.js.map"), "{}").unwrap();
        std::fs::write(dir.path().join("secret.txt"), "no").unwrap();
        let client = ClientPlugins::default();
        client.publish_plugins(&[plugin("p", &entry, false)]);
        let rev = revision(b"bundle");

        let file = client.file("p", "client.js", Some(&rev)).unwrap();
        assert_eq!(file.body, b"bundle");
        assert_eq!(file.content_type, "text/javascript; charset=utf-8");
        assert_eq!(client.file("p", "client.js.map", None).unwrap().body, b"{}");
        // 旧图里的 revision：不拿新内容冒充
        assert!(
            client
                .file("p", "client.js", Some("0000000000000000"))
                .is_none()
        );
        // 只有声明的入口与它的 map
        assert!(client.file("p", "secret.txt", None).is_none());
        assert!(client.file("p", "../secret.txt", None).is_none());
        assert!(client.file("other", "client.js", None).is_none());
    }

    #[test]
    fn display_info_comes_from_the_package_locales() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(dir.path().join("locale")).unwrap();
        std::fs::write(
            dir.path().join("locale/zh-CN.json"),
            r#"{ "meta": { "title": "自选", "description": "看行情", "enableNotice": ["只读", "存在本机"], "disableNotice": "停了就不看" } }"#,
        )
        .unwrap();
        std::fs::write(
            dir.path().join("locale/en.json"),
            r#"{ "meta": { "title": "Watchlist", "enableNotice": [] } }"#,
        )
        .unwrap();
        std::fs::write(dir.path().join("locale/broken.json"), "{").unwrap();
        let manifest = serde_json::json!({ "name": "p", "ftai": { "client": { "entry": "./lib/client.js" } } });
        let ui = PluginUi::read(dir.path(), &manifest).unwrap();
        assert_eq!(
            ui.title,
            Some(BTreeMap::from([
                ("en".into(), "Watchlist".into()),
                ("zh-cn".into(), "自选".into()),
            ]))
        );
        assert_eq!(
            ui.description,
            Some(BTreeMap::from([("zh-cn".into(), "看行情".into())]))
        );
        // 空数组当没有
        assert_eq!(
            ui.enable_notice,
            Some(BTreeMap::from([(
                "zh-cn".into(),
                vec!["只读".to_owned(), "存在本机".to_owned()]
            )]))
        );
        assert_eq!(
            ui.disable_notice,
            Some(BTreeMap::from([("zh-cn".into(), "停了就不看".into())]))
        );
        assert_eq!(ui.client.unwrap().entry, dir.path().join("./lib/client.js"));
        // 没有 locale 目录时没有显示信息
        let bare = tempfile::tempdir().unwrap();
        let ui = PluginUi::read(bare.path(), &serde_json::json!({ "name": "p" })).unwrap();
        assert_eq!((ui.title, ui.description, ui.client), (None, None, None));
    }
}
