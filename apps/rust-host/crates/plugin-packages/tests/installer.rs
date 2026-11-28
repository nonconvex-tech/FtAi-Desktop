//! 安装流程：测试里起一个假的 npm 源，用仓库里随插件运行时分发的那份 pnpm 真实安装、升级、卸载，
//! 核对门禁拒绝时插件目录不变、启动时的再核对跳过契约不再满足的插件。
//!
//! 需要 PATH 上的 node 与 `pnpm install` 装好的 `packages/plugin-runtime/node_modules/pnpm`；找不到时跳过。

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use axum::Router;
use axum::body::Bytes;
use axum::extract::{Path as UrlPath, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use base64::Engine;
use ftai_plugin_packages::{
    BatchInstallOutcome, InstallError, Installer, Pnpm, Rejection, VerifiedInstallItem,
};
use serde_json::{Value, json};
use sha2::Digest;

fn repo() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../..")
}

/// PATH 上的 node 的绝对路径（node 垫片会再次从 PATH 找它，不能给相对名字）。
fn node() -> Option<PathBuf> {
    let name = if cfg!(windows) { "node.exe" } else { "node" };
    std::env::split_paths(&std::env::var_os("PATH")?)
        .map(|dir| dir.join(name))
        .find(|path| path.is_file())
}

fn pnpm() -> Option<Pnpm> {
    let runtime = repo().join("packages/plugin-runtime");
    let entry = runtime.join("node_modules/pnpm/bin/pnpm.mjs");
    Some(Pnpm {
        node: node()?,
        entry: entry.is_file().then_some(entry)?,
        shims: runtime.join("bin"),
    })
}

/// 假的源上的一个包版本：package.json、打好的包文件与发布时间。
struct Published {
    manifest: Value,
    tarball: Vec<u8>,
    time: String,
}

#[derive(Default)]
struct Registry {
    url: String,
    packages: Mutex<HashMap<String, Vec<Published>>>,
    allowlist: Mutex<Option<Value>>,
    work: PathBuf,
}

impl Registry {
    /// 刚发布的版本：不满 pnpm 的发布冷却（1 天）。
    fn publish(&self, manifest: Value) {
        self.publish_at(manifest, jiff::Timestamp::now().to_string());
    }

    /// 早就发布了的版本。
    fn publish_long_ago(&self, manifest: Value) {
        self.publish_at(manifest, "2020-01-01T00:00:00.000Z".to_owned());
    }

    /// 照 npm 的格式打包并登记。
    fn publish_at(&self, manifest: Value, time: String) {
        let name = manifest["name"].as_str().unwrap().to_owned();
        let tarball = std::fs::read(pack(&self.work, &manifest)).unwrap();
        self.packages
            .lock()
            .unwrap()
            .entry(name)
            .or_default()
            .push(Published {
                manifest,
                tarball,
                time,
            });
    }

    fn integrity(tarball: &[u8]) -> String {
        let digest = sha2::Sha512::digest(tarball);
        format!(
            "sha512-{}",
            base64::engine::general_purpose::STANDARD.encode(digest)
        )
    }

    fn version_document(&self, published: &Published) -> Value {
        let mut document = published.manifest.clone();
        let (name, version) = (
            document["name"].as_str().unwrap().to_owned(),
            document["version"].as_str().unwrap().to_owned(),
        );
        document["dist"] = json!({
            "tarball": format!("{}{name}/-/{name}-{version}.tgz", self.url),
            "integrity": Self::integrity(&published.tarball),
        });
        document
    }

    fn integrity_of(&self, name: &str, version: &str) -> String {
        let packages = self.packages.lock().unwrap();
        let published = packages[name]
            .iter()
            .find(|published| published.manifest["version"] == version)
            .unwrap();
        Self::integrity(&published.tarball)
    }
}

/// 照 npm 的格式（`package/` 目录下）把一个包打成 .tgz，放在 `work` 下，返回包文件的路径。
fn pack(work: &Path, manifest: &Value) -> PathBuf {
    let name = manifest["name"].as_str().unwrap().replace('/', "+");
    let version = manifest["version"].as_str().unwrap();
    let root = work.join(format!("{name}-{version}"));
    std::fs::create_dir_all(root.join("package/lib")).unwrap();
    std::fs::write(root.join("package/package.json"), manifest.to_string()).unwrap();
    std::fs::write(
        root.join("package/lib/index.js"),
        "export const name = 'test'\n",
    )
    .unwrap();
    let file = root.join("package.tgz");
    let status = std::process::Command::new("tar")
        .args([
            "-czf",
            file.to_str().unwrap(),
            "-C",
            root.to_str().unwrap(),
            "package",
        ])
        // macOS 的 tar 默认带上扩展属性的 ._ 文件
        .env("COPYFILE_DISABLE", "1")
        .status()
        .unwrap();
    assert!(status.success());
    file
}

async fn allowlist(State(registry): State<Arc<Registry>>) -> Response {
    match registry.allowlist.lock().unwrap().clone() {
        Some(allowlist) => axum::Json(allowlist).into_response(),
        None => StatusCode::SERVICE_UNAVAILABLE.into_response(),
    }
}

async fn packument(
    State(registry): State<Arc<Registry>>,
    UrlPath(name): UrlPath<String>,
) -> Response {
    let packages = registry.packages.lock().unwrap();
    let Some(versions) = packages.get(&name) else {
        return StatusCode::NOT_FOUND.into_response();
    };
    let latest = versions.last().unwrap().manifest["version"].clone();
    let documents: serde_json::Map<String, Value> = versions
        .iter()
        .map(|published| {
            (
                published.manifest["version"].as_str().unwrap().to_owned(),
                registry.version_document(published),
            )
        })
        .collect();
    let times: serde_json::Map<String, Value> = versions
        .iter()
        .map(|published| {
            (
                published.manifest["version"].as_str().unwrap().to_owned(),
                json!(published.time),
            )
        })
        .collect();
    axum::Json(json!({ "name": name, "dist-tags": { "latest": latest }, "versions": documents, "time": times })).into_response()
}

async fn version(
    State(registry): State<Arc<Registry>>,
    UrlPath((name, version)): UrlPath<(String, String)>,
) -> Response {
    let packages = registry.packages.lock().unwrap();
    match packages.get(&name).and_then(|versions| {
        versions
            .iter()
            .find(|published| published.manifest["version"] == version)
    }) {
        Some(published) => axum::Json(registry.version_document(published)).into_response(),
        None => StatusCode::NOT_FOUND.into_response(),
    }
}

async fn tarball(
    State(registry): State<Arc<Registry>>,
    UrlPath((name, file)): UrlPath<(String, String)>,
) -> Response {
    let packages = registry.packages.lock().unwrap();
    let found = packages.get(&name).and_then(|versions| {
        versions.iter().find(|published| {
            file == format!(
                "{name}-{}.tgz",
                published.manifest["version"].as_str().unwrap()
            )
        })
    });
    match found {
        Some(published) => Bytes::from(published.tarball.clone()).into_response(),
        None => StatusCode::NOT_FOUND.into_response(),
    }
}

fn plugin(name: &str, version: &str, contract: &str) -> Value {
    json!({
        "name": name,
        "version": version,
        "type": "module",
        "ftai": { "host": "./lib/index.js", "contract": contract },
        "dependencies": { "helper": "1.0.0" },
    })
}

/// 插件的界面一半引用 `external` 里的行（两半都有）。
fn client_plugin(name: &str, version: &str, external: &[&str]) -> Value {
    let mut manifest = plugin(name, version, "^2.0.0");
    manifest["ftai"]["client"] = json!({ "entry": "./lib/client.js", "external": external });
    manifest
}

/// 0.13 组合里应用的行（宿主组合清单的 `APP_ROWS`）。
const VUE_ROWS: [&str; 2] = ["@ftai/client-vue", "@ftai/client-app"];
/// 模拟 0.14 的组合：撤掉 Vue 的行，换上 React 的行。
const REACT_ROWS: [&str; 2] = ["@ftai/client-react", "@ftai/client-app"];

fn rows(rows: &[&str]) -> Vec<String> {
    rows.iter().map(|row| (*row).to_owned()).collect()
}

struct Setup {
    registry: Arc<Registry>,
    installer: Installer,
    work: tempfile::TempDir,
}

async fn setup(checks_allowlist: bool) -> Option<Setup> {
    setup_with(checks_allowlist, &VUE_ROWS).await
}

/// 起一个假的源，包文件打在 `work` 下，已经发布了测试共用的几个包（都满了发布冷却）。
async fn start_registry(work: PathBuf) -> Arc<Registry> {
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
        .await
        .unwrap();
    let url = format!(
        "http://127.0.0.1:{}/",
        listener.local_addr().unwrap().port()
    );
    let registry = Arc::new(Registry {
        url,
        work,
        ..Registry::default()
    });
    registry.publish_long_ago(json!({ "name": "helper", "version": "1.0.0" }));
    registry.publish_long_ago(plugin("ok-plugin", "1.0.0", "^2.0.0"));
    registry.publish_long_ago(plugin("old-plugin", "1.0.0", "^1.0.0"));
    registry.publish_long_ago(json!({ "name": "not-plugin", "version": "1.0.0" }));
    let app = Router::new()
        .route("/-/allowlist", get(allowlist))
        .route("/{name}", get(packument))
        .route("/{name}/{version}", get(version))
        .route("/{name}/-/{file}", get(tarball))
        .with_state(registry.clone());
    tokio::spawn(async move { axum::serve(listener, app).await });
    registry
}

/// 同 [`setup`]，组合提供的是 `app_rows`。
async fn setup_with(checks_allowlist: bool, app_rows: &[&str]) -> Option<Setup> {
    let pnpm = pnpm()?;
    let work = tempfile::tempdir().unwrap();
    let registry = start_registry(work.path().join("registry")).await;
    let url = registry.url.clone();
    let installer = Installer::new(
        work.path().join("plugins"),
        pnpm,
        &url,
        checks_allowlist.then(|| format!("{url}-/allowlist")),
        rows(app_rows),
    )
    .unwrap();
    Some(Setup {
        registry,
        installer,
        work,
    })
}

fn installed(installer: &Installer) -> Value {
    let text = std::fs::read_to_string(installer.dir().join("package.json")).unwrap();
    serde_json::from_str::<Value>(&text).unwrap()["dependencies"].clone()
}

async fn versions(installer: &Installer) -> Vec<(String, String)> {
    let rechecked = installer.recheck().await.unwrap();
    assert_eq!(rechecked.rejected, Vec::new());
    rechecked
        .verified
        .into_iter()
        .map(|plugin| (plugin.name, plugin.version))
        .collect()
}

#[tokio::test]
async fn installs_upgrades_and_uninstalls() {
    let Some(Setup {
        installer,
        registry,
        ..
    }) = setup(false).await
    else {
        eprintln!("skipped: node or pnpm not found");
        return;
    };
    assert_eq!(versions(&installer).await, Vec::new());

    // 发布冷却（同 0.12）：只写包名时装满一天的 1.0.0，不装刚发布的 1.1.0
    registry.publish(plugin("ok-plugin", "1.1.0", "^2.0.0"));
    installer.install("ok-plugin").await.unwrap();
    assert_eq!(
        versions(&installer).await,
        vec![("ok-plugin".to_owned(), "1.0.0".to_owned())]
    );
    let verified = installer.recheck().await.unwrap().verified.remove(0);
    let entry =
        ftai_plugin_packages::host_entry(&installer.package_dir(&verified), &verified.manifest)
            .unwrap()
            .unwrap();
    assert!(entry.is_file(), "{entry:?}");
    // 插件的依赖按 pnpm 的布局放在插件实际所在目录的旁边，插件按 Node 的解析找得到它
    let package = entry.canonicalize().unwrap();
    let beside = package
        .ancestors()
        .nth(3)
        .unwrap()
        .join("helper/package.json");
    assert!(beside.is_file(), "{beside:?}");

    // 指定精确版本就装刚发布的版本，包括装上之后才发布的（缓存的元数据里没有它）
    installer.install("ok-plugin@1.1.0").await.unwrap();
    assert_eq!(
        versions(&installer).await,
        vec![("ok-plugin".to_owned(), "1.1.0".to_owned())]
    );
    registry.publish(plugin("ok-plugin", "1.2.0", "^2.0.0"));
    installer.install("ok-plugin@1.2.0").await.unwrap();
    assert_eq!(
        versions(&installer).await,
        vec![("ok-plugin".to_owned(), "1.2.0".to_owned())]
    );

    installer.uninstall("ok-plugin").await.unwrap();
    assert_eq!(versions(&installer).await, Vec::new());
    assert!(!installer.dir().join("node_modules/ok-plugin").exists());
    assert!(installer.uninstall("ok-plugin").await.is_err());
}

/// 插件市场的安装：只装精确版本，源上这个版本的哈希不是要求的那个时拒绝，插件目录不变。
#[tokio::test]
async fn verified_installs_take_only_the_expected_package_file() {
    let Some(Setup {
        installer,
        registry,
        ..
    }) = setup(false).await
    else {
        eprintln!("skipped: node or pnpm not found");
        return;
    };
    // 刚发布的版本照样装得上：只有这一个版本满足要求
    registry.publish(plugin("ok-plugin", "1.1.0", "^2.0.0"));
    let integrity = registry.integrity_of("ok-plugin", "1.1.0");
    installer
        .install_verified("ok-plugin", "1.1.0", &integrity)
        .await
        .unwrap();
    assert_eq!(
        versions(&installer).await,
        vec![("ok-plugin".to_owned(), "1.1.0".to_owned())]
    );
    assert_eq!(
        installer.installed_versions().await.unwrap(),
        vec![("ok-plugin".to_owned(), "1.1.0".to_owned())]
    );

    let before = installed(&installer);
    let wrong = registry.integrity_of("ok-plugin", "1.0.0");
    match installer
        .install_verified("ok-plugin", "1.0.0", &integrity)
        .await
    {
        Err(InstallError::IntegrityMismatch(package)) => assert_eq!(package, "ok-plugin@1.0.0"),
        other => panic!("{other:?}"),
    }
    assert_ne!(wrong, integrity);
    for version in ["^1.0.0", "latest", "1.0.0 || 2.0.0"] {
        assert!(matches!(
            installer
                .install_verified("ok-plugin", version, &wrong)
                .await,
            Err(InstallError::InvalidSpec(_))
        ));
    }
    assert_eq!(installed(&installer), before);
    assert!(!installer.dir().join(".staging").exists());
}

/// 市场批量安装的一项：源上这个版本的哈希。
fn item(registry: &Registry, name: &str, version: &str) -> VerifiedInstallItem {
    VerifiedInstallItem {
        name: name.to_owned(),
        version: version.to_owned(),
        integrity: registry.integrity_of(name, version),
    }
}

/// 批量的结论里失败的项：包名与错误码。
fn failures(outcome: &BatchInstallOutcome) -> Vec<(&str, &str)> {
    outcome
        .failed
        .iter()
        .map(|(name, error)| (name.as_str(), error.code()))
        .collect()
}

/// 全部更新：几个插件一次装上，都换成要求的版本。
#[tokio::test]
async fn verified_batches_install_together() {
    let Some(Setup {
        installer,
        registry,
        ..
    }) = setup(false).await
    else {
        eprintln!("skipped: node or pnpm not found");
        return;
    };
    registry.publish_long_ago(plugin("other-plugin", "1.0.0", "^2.0.0"));
    installer.install("ok-plugin@1.0.0").await.unwrap();
    installer.install("other-plugin@1.0.0").await.unwrap();
    registry.publish(plugin("ok-plugin", "1.1.0", "^2.0.0"));
    registry.publish(plugin("other-plugin", "1.1.0", "^2.0.0"));

    let outcome = installer
        .install_verified_batch(&[
            item(&registry, "ok-plugin", "1.1.0"),
            item(&registry, "other-plugin", "1.1.0"),
        ])
        .await;
    assert_eq!(outcome.succeeded, ["ok-plugin", "other-plugin"]);
    assert_eq!(failures(&outcome), []);
    assert_eq!(
        versions(&installer).await,
        vec![
            ("ok-plugin".to_owned(), "1.1.0".to_owned()),
            ("other-plugin".to_owned(), "1.1.0".to_owned())
        ]
    );
    assert!(!installer.dir().join(".staging").exists());
    assert!(
        installer
            .install_verified_batch(&[])
            .await
            .succeeded
            .is_empty()
    );
}

/// 一项装不上（哈希不对、门禁拒绝、写法不对）时逐个再装：其余照常换成新版本，失败的保持原样。
#[tokio::test]
async fn a_failing_item_does_not_hold_back_the_rest_of_the_batch() {
    let Some(Setup {
        installer,
        registry,
        ..
    }) = setup(false).await
    else {
        eprintln!("skipped: node or pnpm not found");
        return;
    };
    registry.publish_long_ago(plugin("other-plugin", "1.0.0", "^2.0.0"));
    registry.publish_long_ago(plugin("third-plugin", "1.0.0", "^2.0.0"));
    for spec in [
        "ok-plugin@1.0.0",
        "other-plugin@1.0.0",
        "third-plugin@1.0.0",
    ] {
        installer.install(spec).await.unwrap();
    }
    registry.publish(plugin("ok-plugin", "1.1.0", "^2.0.0"));
    registry.publish(plugin("other-plugin", "1.1.0", "^2.0.0"));
    registry.publish(plugin("third-plugin", "2.0.0", "^1.0.0"));
    let mut mismatched = item(&registry, "other-plugin", "1.1.0");
    mismatched.integrity = registry.integrity_of("other-plugin", "1.0.0");
    // 只认精确版本：范围不进 pnpm
    let ranged = VerifiedInstallItem {
        name: "ranged-plugin".to_owned(),
        version: "^1.0.0".to_owned(),
        integrity: "sha512-unused".to_owned(),
    };

    let outcome = installer
        .install_verified_batch(&[
            item(&registry, "ok-plugin", "1.1.0"),
            mismatched,
            item(&registry, "third-plugin", "2.0.0"),
            ranged,
        ])
        .await;
    assert_eq!(outcome.succeeded, ["ok-plugin"]);
    let mut failed = failures(&outcome);
    failed.sort();
    assert_eq!(
        failed,
        [
            ("other-plugin", "integrity_mismatch"),
            ("ranged-plugin", "invalid_spec"),
            ("third-plugin", "plugin_incompatible"),
        ]
    );
    assert_eq!(
        versions(&installer).await,
        vec![
            ("ok-plugin".to_owned(), "1.1.0".to_owned()),
            ("other-plugin".to_owned(), "1.0.0".to_owned()),
            ("third-plugin".to_owned(), "1.0.0".to_owned())
        ]
    );
    assert!(!installer.dir().join(".staging").exists());
}

/// 已装的插件在源上没了：插件目录过不了核对，整批都记同一个错误，插件目录不变。
#[tokio::test]
async fn an_unavailable_installed_plugin_stops_the_whole_batch() {
    let Some(Setup {
        installer,
        registry,
        ..
    }) = setup(false).await
    else {
        eprintln!("skipped: node or pnpm not found");
        return;
    };
    registry.publish_long_ago(plugin("other-plugin", "1.0.0", "^2.0.0"));
    registry.publish_long_ago(plugin("gone-plugin", "1.0.0", "^2.0.0"));
    for spec in ["ok-plugin@1.0.0", "other-plugin@1.0.0", "gone-plugin@1.0.0"] {
        installer.install(spec).await.unwrap();
    }
    registry.publish(plugin("ok-plugin", "1.1.0", "^2.0.0"));
    registry.publish(plugin("other-plugin", "1.1.0", "^2.0.0"));
    let items = [
        item(&registry, "ok-plugin", "1.1.0"),
        item(&registry, "other-plugin", "1.1.0"),
    ];
    registry.packages.lock().unwrap().remove("gone-plugin");
    forget_cache(&installer);

    let before = plugin_files(&installer);
    let outcome = installer.install_verified_batch(&items).await;
    assert!(outcome.succeeded.is_empty());
    let named: Vec<(&str, String)> = outcome
        .failed
        .iter()
        .map(|(name, error)| (name.as_str(), error.to_string()))
        .collect();
    assert_eq!(
        named,
        [
            (
                "ok-plugin",
                "installed_plugin_unavailable: gone-plugin".to_owned()
            ),
            (
                "other-plugin",
                "installed_plugin_unavailable: gone-plugin".to_owned()
            ),
        ]
    );
    assert_eq!(plugin_files(&installer), before);
}

/// 换源不影响已装的插件：lockfile 里源上的包只记哈希，再核对照常通过；之后的安装走新的源。
#[tokio::test]
async fn switching_the_registry_keeps_installed_plugins() {
    let Some(Setup {
        installer, work, ..
    }) = setup(false).await
    else {
        eprintln!("skipped: node or pnpm not found");
        return;
    };
    installer.install("ok-plugin@1.0.0").await.unwrap();

    // 另一个源上同样的包（镜像），另外只有它才有的插件
    let mirror = start_registry(work.path().join("mirror")).await;
    mirror.publish_long_ago(plugin("mirror-plugin", "1.0.0", "^2.0.0"));
    installer.set_registry(&mirror.url).await.unwrap();
    assert_eq!(installer.registry(), mirror.url);
    assert_eq!(
        versions(&installer).await,
        vec![("ok-plugin".to_owned(), "1.0.0".to_owned())]
    );

    installer.install("mirror-plugin").await.unwrap();
    let mut installed_now = versions(&installer).await;
    installed_now.sort();
    assert_eq!(
        installed_now,
        vec![
            ("mirror-plugin".to_owned(), "1.0.0".to_owned()),
            ("ok-plugin".to_owned(), "1.0.0".to_owned()),
        ]
    );
    let npmrc = std::fs::read_to_string(installer.dir().join(".npmrc")).unwrap();
    assert!(
        npmrc.contains(&format!("registry={}", mirror.url)),
        "{npmrc}"
    );
    assert!(installer.set_registry("ftp://example.com/").await.is_err());
    assert_eq!(installer.registry(), mirror.url);
}

/// 插件目录 `tarballs/` 里的包文件名，排好序。
fn tarballs(installer: &Installer) -> Vec<String> {
    let mut files: Vec<String> = std::fs::read_dir(installer.dir().join("tarballs"))
        .map(|entries| {
            entries
                .map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
                .collect()
        })
        .unwrap_or_default();
    files.sort();
    files
}

/// 本地包文件（profile 用）：开了才收；装进 `tarballs/` 自成一体（原文件删了也照常），依赖照常从源上装；升级换文件、旧的
/// 删掉；门禁拒绝时插件目录与 `tarballs/` 都不变；卸载后包文件随之删掉。
#[tokio::test]
async fn local_tarballs_install_into_the_plugin_directory() {
    let Some(Setup {
        installer, work, ..
    }) = setup(false).await
    else {
        eprintln!("skipped: node or pnpm not found");
        return;
    };
    let od = |version: &str, contract: &str| {
        let dir = work
            .path()
            .join(format!("od-{version}-{}", contract.replace('^', "")));
        pack(&dir, &plugin("@acme/od", version, contract))
    };
    let first = od("0.1.0", "^2.0.0");
    assert_eq!(
        installer.install_tarball(&first).await.unwrap_err().code(),
        "invalid_spec"
    );
    let installer = installer.allow_local_tarballs();
    assert_eq!(installer.install_tarball(&first).await.unwrap(), "@acme/od");
    std::fs::remove_file(&first).unwrap();
    assert_eq!(
        versions(&installer).await,
        vec![("@acme/od".to_owned(), "0.1.0".to_owned())]
    );
    let verified = installer.recheck().await.unwrap().verified.remove(0);
    let entry =
        ftai_plugin_packages::host_entry(&installer.package_dir(&verified), &verified.manifest)
            .unwrap()
            .unwrap();
    assert!(entry.is_file(), "{entry:?}");
    let [file] = tarballs(&installer).try_into().unwrap();
    assert!(file.starts_with("acme-od-0.1.0-"), "{file}");

    // 源上的插件与本地包文件并存，之后的安装照常
    installer.install("ok-plugin").await.unwrap();
    installer
        .install_tarball(&od("0.2.0", "^2.0.0"))
        .await
        .unwrap();
    assert_eq!(
        versions(&installer).await,
        vec![
            ("@acme/od".to_owned(), "0.2.0".to_owned()),
            ("ok-plugin".to_owned(), "1.0.0".to_owned())
        ]
    );
    let [upgraded] = tarballs(&installer).try_into().unwrap();
    assert!(upgraded.starts_with("acme-od-0.2.0-"), "{upgraded}");

    let before = (plugin_files(&installer), tarballs(&installer));
    let error = installer
        .install_tarball(&od("0.3.0", "^1.0.0"))
        .await
        .unwrap_err();
    assert_eq!(error.code(), "plugin_incompatible");
    assert_eq!((plugin_files(&installer), tarballs(&installer)), before);
    let garbage = work.path().join("garbage.tgz");
    std::fs::write(&garbage, b"not a tarball").unwrap();
    assert_eq!(
        installer
            .install_tarball(&garbage)
            .await
            .unwrap_err()
            .code(),
        "invalid_tarball"
    );

    installer.uninstall("@acme/od").await.unwrap();
    assert_eq!(tarballs(&installer), Vec::<String>::new());
    assert_eq!(
        versions(&installer).await,
        vec![("ok-plugin".to_owned(), "1.0.0".to_owned())]
    );
}

/// 清掉 pnpm 的缓存：之前的核对结论随之不在，下一次操作按发布冷却重新核对整个 lockfile。
fn forget_cache(installer: &Installer) {
    std::fs::remove_dir_all(installer.dir().join(".pnpm-home/cache")).unwrap();
}

#[tokio::test]
async fn fresh_packages_in_the_plugin_directory_do_not_block_later_operations() {
    let Some(Setup {
        installer,
        registry,
        ..
    }) = setup(false).await
    else {
        eprintln!("skipped: node or pnpm not found");
        return;
    };
    // 没有满一天的版本时装刚发布的（同 0.12），目录里从此有不满一天的包
    registry.publish(plugin("fresh-plugin", "1.0.0", "^2.0.0"));
    installer.install("fresh-plugin").await.unwrap();
    forget_cache(&installer);
    installer.install("ok-plugin@1.0.0").await.unwrap();
    assert_eq!(
        versions(&installer).await,
        vec![
            ("fresh-plugin".to_owned(), "1.0.0".to_owned()),
            ("ok-plugin".to_owned(), "1.0.0".to_owned())
        ]
    );
    forget_cache(&installer);
    installer.uninstall("ok-plugin").await.unwrap();
    forget_cache(&installer);
    installer.uninstall("fresh-plugin").await.unwrap();
    assert_eq!(versions(&installer).await, Vec::new());
}

/// 已装的插件从源上没了：核对 lockfile 过不去，新的安装报稳定的错误码、指明是哪个插件，插件目录不变。卸载它走得通，之后照常。
#[tokio::test]
async fn an_installed_plugin_gone_from_the_registry_is_named_and_can_be_removed() {
    let Some(Setup {
        installer,
        registry,
        ..
    }) = setup(false).await
    else {
        eprintln!("skipped: node or pnpm not found");
        return;
    };
    registry.publish_long_ago(plugin("other-plugin", "1.0.0", "^2.0.0"));
    installer.install("ok-plugin").await.unwrap();
    registry.packages.lock().unwrap().remove("ok-plugin");
    forget_cache(&installer);

    let before = plugin_files(&installer);
    let error = installer.install("other-plugin").await.unwrap_err();
    assert_eq!(error.code(), "installed_plugin_unavailable");
    assert_eq!(error.to_string(), "installed_plugin_unavailable: ok-plugin");
    assert_eq!(plugin_files(&installer), before);

    // 要装的包本身不存在：pnpm 不是在核对时失败的，不算到已装的插件头上
    registry.publish_long_ago(plugin("ok-plugin", "1.0.0", "^2.0.0"));
    forget_cache(&installer);
    let error = installer.install("no-such-plugin").await.unwrap_err();
    assert_eq!(error.code(), "install_failed");
    registry.packages.lock().unwrap().remove("ok-plugin");
    forget_cache(&installer);

    installer.uninstall("ok-plugin").await.unwrap();
    assert_eq!(versions(&installer).await, Vec::new());
    assert!(!installer.dir().join("node_modules/ok-plugin").exists());
    installer.install("other-plugin").await.unwrap();
    assert_eq!(
        versions(&installer).await,
        vec![("other-plugin".to_owned(), "1.0.0".to_owned())]
    );
}

/// 依赖从源上没了：列出依赖到它的插件。卸载时跳过核对只限那一次：还留着这个依赖的插件照样挡住下一次安装。
#[tokio::test]
async fn a_dependency_gone_from_the_registry_names_the_plugins_that_use_it() {
    let Some(Setup {
        installer,
        registry,
        ..
    }) = setup(false).await
    else {
        eprintln!("skipped: node or pnpm not found");
        return;
    };
    registry.publish_long_ago(plugin("other-plugin", "1.0.0", "^2.0.0"));
    registry.publish_long_ago(plugin("third-plugin", "1.0.0", "^2.0.0"));
    installer.install("ok-plugin").await.unwrap();
    installer.install("other-plugin").await.unwrap();
    registry.packages.lock().unwrap().remove("helper");
    forget_cache(&installer);

    let error = installer.install("third-plugin").await.unwrap_err();
    assert_eq!(
        error.to_string(),
        "installed_plugin_unavailable: ok-plugin, other-plugin"
    );

    installer.uninstall("ok-plugin").await.unwrap();
    forget_cache(&installer);
    let error = installer.install("third-plugin").await.unwrap_err();
    assert_eq!(
        error.to_string(),
        "installed_plugin_unavailable: other-plugin"
    );
    assert_eq!(
        versions(&installer).await,
        vec![("other-plugin".to_owned(), "1.0.0".to_owned())]
    );
}

/// 不满一天、带豁免的已装插件从源上没了：豁免让它跳过核对，pnpm 到解析依赖时才查不到。同样报稳定的错误码、指明插件，卸载走得通。
#[tokio::test]
async fn an_exempted_plugin_gone_from_the_registry_is_named() {
    let Some(Setup {
        installer,
        registry,
        ..
    }) = setup(false).await
    else {
        eprintln!("skipped: node or pnpm not found");
        return;
    };
    registry.publish(plugin("fresh-plugin", "1.0.0", "^2.0.0"));
    registry.publish_long_ago(plugin("other-plugin", "1.0.0", "^2.0.0"));
    installer.install("fresh-plugin").await.unwrap();
    let workspace = std::fs::read_to_string(installer.dir().join("pnpm-workspace.yaml")).unwrap();
    assert!(workspace.contains("fresh-plugin@1.0.0"), "{workspace}");
    registry.packages.lock().unwrap().remove("fresh-plugin");
    forget_cache(&installer);

    let before = plugin_files(&installer);
    let error = installer.install("other-plugin").await.unwrap_err();
    assert_eq!(
        error.to_string(),
        "installed_plugin_unavailable: fresh-plugin"
    );
    assert_eq!(plugin_files(&installer), before);

    installer.uninstall("fresh-plugin").await.unwrap();
    installer.install("other-plugin").await.unwrap();
    assert_eq!(
        versions(&installer).await,
        vec![("other-plugin".to_owned(), "1.0.0".to_owned())]
    );
}

/// 包还在、只有装着的版本被删：带不带豁免、精确版本还是范围，pnpm 的说法都不一样，都要指明插件，卸载都走得通。
#[tokio::test]
async fn a_version_gone_from_the_registry_is_named() {
    for (spec, fresh) in [
        ("kept-plugin", true),
        ("kept-plugin@1.0.0", true),
        ("kept-plugin", false),
        ("kept-plugin@1.0.0", false),
    ] {
        let Some(Setup {
            installer,
            registry,
            ..
        }) = setup(false).await
        else {
            eprintln!("skipped: node or pnpm not found");
            return;
        };
        if fresh {
            registry.publish(plugin("kept-plugin", "1.0.0", "^2.0.0"));
        } else {
            registry.publish_long_ago(plugin("kept-plugin", "1.0.0", "^2.0.0"));
        }
        registry.publish_long_ago(plugin("other-plugin", "1.0.0", "^2.0.0"));
        installer.install(spec).await.unwrap();
        registry.publish_long_ago(plugin("kept-plugin", "2.0.0", "^2.0.0"));
        registry
            .packages
            .lock()
            .unwrap()
            .get_mut("kept-plugin")
            .unwrap()
            .retain(|published| published.manifest["version"] != "1.0.0");
        forget_cache(&installer);

        let error = installer.install("other-plugin").await.unwrap_err();
        assert_eq!(
            error.to_string(),
            "installed_plugin_unavailable: kept-plugin",
            "{spec}, fresh: {fresh}"
        );

        forget_cache(&installer);
        installer.uninstall("kept-plugin").await.unwrap();
        installer.install("other-plugin").await.unwrap();
        assert_eq!(
            versions(&installer).await,
            vec![("other-plugin".to_owned(), "1.0.0".to_owned())]
        );
    }
}

/// 不满一天、带豁免的依赖从源上没了：列出依赖到它的插件。
#[tokio::test]
async fn an_exempted_dependency_gone_from_the_registry_names_the_plugin_that_uses_it() {
    let Some(Setup {
        installer,
        registry,
        ..
    }) = setup(false).await
    else {
        eprintln!("skipped: node or pnpm not found");
        return;
    };
    registry.publish(json!({ "name": "fresh-dep", "version": "1.0.0" }));
    let mut manifest = plugin("uses-fresh", "1.0.0", "^2.0.0");
    manifest["dependencies"] = json!({ "fresh-dep": "1.0.0" });
    registry.publish_long_ago(manifest);
    registry.publish_long_ago(plugin("other-plugin", "1.0.0", "^2.0.0"));
    installer.install("uses-fresh").await.unwrap();
    registry.packages.lock().unwrap().remove("fresh-dep");
    forget_cache(&installer);

    let error = installer.install("other-plugin").await.unwrap_err();
    assert_eq!(
        error.to_string(),
        "installed_plugin_unavailable: uses-fresh"
    );
}

/// 要装的包或版本本身不存在：装着的都还在，不算到已装的插件头上。要升级到的版本不存在时 pnpm 点名的是已装的包，问过源才知道
/// 装着的版本还在。
#[tokio::test]
async fn what_the_registry_lacks_for_the_install_itself_is_not_blamed_on_installed_plugins() {
    let Some(Setup {
        installer,
        registry,
        ..
    }) = setup(false).await
    else {
        eprintln!("skipped: node or pnpm not found");
        return;
    };
    registry.publish(plugin("fresh-plugin", "1.0.0", "^2.0.0"));
    registry.publish_long_ago(plugin("other-plugin", "1.0.0", "^2.0.0"));
    installer.install("fresh-plugin").await.unwrap();
    let before = plugin_files(&installer);
    for spec in [
        "no-such-plugin",
        "other-plugin@9.9.9",
        "fresh-plugin@9.9.9",
        "ok-plugin@^9.0.0",
    ] {
        forget_cache(&installer);
        let error = installer.install(spec).await.unwrap_err();
        assert_eq!(error.code(), "install_failed", "{spec}: {error}");
        assert_eq!(plugin_files(&installer), before, "{spec}");
    }
}

/// 插件目录里由安装改写的三份文件（没有的为 None）。
fn plugin_files(installer: &Installer) -> Vec<Option<String>> {
    ["package.json", "pnpm-lock.yaml", "pnpm-workspace.yaml"]
        .iter()
        .map(|file| std::fs::read_to_string(installer.dir().join(file)).ok())
        .collect()
}

/// 依赖带安装脚本的插件：门禁放行，`pnpm install` 失败（pnpm 11 默认不运行安装脚本并报错）。
fn needs_build(registry: &Registry, name: &str, version: &str) {
    let mut manifest = plugin(name, version, "^2.0.0");
    manifest["dependencies"] = json!({ "scripted": "1.0.0" });
    registry.publish_long_ago(manifest);
}

#[tokio::test]
async fn failed_installs_leave_the_plugin_directory_as_it_was() {
    let Some(Setup {
        installer,
        registry,
        ..
    }) = setup(false).await
    else {
        eprintln!("skipped: node or pnpm not found");
        return;
    };
    registry.publish_long_ago(json!({
        "name": "scripted",
        "version": "1.0.0",
        "scripts": { "postinstall": "node -e \"require('fs').writeFileSync('built', '')\"" },
    }));
    needs_build(&registry, "build-plugin", "1.0.0");
    needs_build(&registry, "ok-plugin", "1.1.0");
    let failed = |result: Result<(), InstallError>| {
        assert!(matches!(result, Err(InstallError::Failed(_))), "{result:?}")
    };

    // 第一次安装就失败：之前什么也没装，只剩安装器建的空目录
    failed(installer.install("build-plugin@1.0.0").await);
    assert_eq!(
        plugin_files(&installer),
        [
            Some("{\n  \"private\": true\n}\n".to_owned()),
            None,
            Some("packages:\n  - .\n".to_owned())
        ]
    );
    assert!(!installer.dir().join("node_modules").exists());
    assert_eq!(versions(&installer).await, Vec::new());

    // 升级失败：已装的版本照旧，node_modules 里也换回旧版本
    installer.install("ok-plugin@1.0.0").await.unwrap();
    let before = plugin_files(&installer);
    failed(installer.install("ok-plugin@1.1.0").await);
    assert_eq!(plugin_files(&installer), before);
    let manifest: Value = serde_json::from_str(
        &std::fs::read_to_string(installer.dir().join("node_modules/ok-plugin/package.json"))
            .unwrap(),
    )
    .unwrap();
    assert_eq!(manifest["version"], "1.0.0");
    // 再装一个失败的插件：目录里不留下它
    failed(installer.install("build-plugin@1.0.0").await);
    assert_eq!(plugin_files(&installer), before);
    assert!(!installer.dir().join("node_modules/build-plugin").exists());
    assert_eq!(
        versions(&installer).await,
        vec![("ok-plugin".to_owned(), "1.0.0".to_owned())]
    );

    // 之后的安装照常
    registry.publish_long_ago(plugin("other-plugin", "1.0.0", "^2.0.0"));
    installer.install("other-plugin@1.0.0").await.unwrap();
    assert_eq!(
        versions(&installer).await,
        vec![
            ("ok-plugin".to_owned(), "1.0.0".to_owned()),
            ("other-plugin".to_owned(), "1.0.0".to_owned())
        ]
    );
    assert!(!installer.dir().join(".staging").exists());
}

#[tokio::test]
async fn rejected_installs_leave_the_plugin_directory_unchanged() {
    let Some(Setup { installer, .. }) = setup(false).await else {
        eprintln!("skipped: node or pnpm not found");
        return;
    };
    installer.install("ok-plugin@1.0.0").await.unwrap();
    let before = installed(&installer);

    match installer.install("old-plugin").await {
        Err(InstallError::Rejected(Rejection::Incompatible { packages })) => {
            assert_eq!(
                packages,
                vec![("old-plugin@1.0.0".to_owned(), "^1.0.0".to_owned())]
            );
        }
        other => panic!("{other:?}"),
    }
    match installer.install("not-plugin").await {
        Err(InstallError::Rejected(Rejection::Unsupported { packages })) => {
            assert_eq!(packages, vec!["not-plugin@1.0.0"])
        }
        other => panic!("{other:?}"),
    }
    assert!(matches!(
        installer.install("ok-plugin@file:../x").await,
        Err(InstallError::InvalidSpec(_))
    ));
    assert!(matches!(
        installer.install("missing-plugin").await,
        Err(InstallError::Failed(_))
    ));

    assert_eq!(installed(&installer), before);
    assert!(!installer.dir().join(".staging").exists());
    assert!(!installer.dir().join("node_modules/old-plugin").exists());
    assert_eq!(
        versions(&installer).await,
        vec![("ok-plugin".to_owned(), "1.0.0".to_owned())]
    );
}

#[tokio::test]
async fn the_allowlist_is_fetched_at_install_time() {
    let Some(Setup {
        registry,
        installer,
        ..
    }) = setup(true).await
    else {
        eprintln!("skipped: node or pnpm not found");
        return;
    };
    // 取不到白名单：一律拒绝
    match installer.install("ok-plugin@1.0.0").await {
        Err(InstallError::Rejected(Rejection::NotAllowed { packages })) => {
            assert_eq!(packages, vec!["helper@1.0.0", "ok-plugin@1.0.0"]);
        }
        other => panic!("{other:?}"),
    }
    // 白名单里只有插件本身，没有它的依赖
    let plugin = json!({ "name": "ok-plugin", "version": "1.0.0", "integrity": registry.integrity_of("ok-plugin", "1.0.0") });
    *registry.allowlist.lock().unwrap() = Some(json!({ "packages": [plugin] }));
    match installer.install("ok-plugin@1.0.0").await {
        Err(InstallError::Rejected(Rejection::NotAllowed { packages })) => {
            assert_eq!(packages, vec!["helper@1.0.0"])
        }
        other => panic!("{other:?}"),
    }
    let helper = json!({ "name": "helper", "version": "1.0.0", "integrity": registry.integrity_of("helper", "1.0.0") });
    *registry.allowlist.lock().unwrap() = Some(json!({ "packages": [plugin, helper] }));
    installer.install("ok-plugin@1.0.0").await.unwrap();
    assert_eq!(
        versions(&installer).await,
        vec![("ok-plugin".to_owned(), "1.0.0".to_owned())]
    );
}

#[tokio::test]
async fn the_startup_recheck_skips_plugins_whose_contract_no_longer_holds() {
    let Some(Setup { installer, .. }) = setup(false).await else {
        eprintln!("skipped: node or pnpm not found");
        return;
    };
    installer.install("ok-plugin@1.0.0").await.unwrap();
    // 相当于桌面端升级后契约的 major 变了：已装的插件要求的范围不再满足
    let manifest = installer.dir().join("node_modules/ok-plugin/package.json");
    let mut changed: Value = serde_json::from_slice(&std::fs::read(&manifest).unwrap()).unwrap();
    changed["ftai"]["contract"] = json!("^3.0.0");
    std::fs::remove_file(&manifest).unwrap();
    std::fs::write(&manifest, changed.to_string()).unwrap();

    let rechecked = installer.recheck().await.unwrap();
    assert_eq!(rechecked.verified, Vec::new());
    assert_eq!(
        rechecked.rejected,
        vec![(
            "ok-plugin".to_owned(),
            Rejection::Incompatible {
                packages: vec![("ok-plugin@1.0.0".to_owned(), "^3.0.0".to_owned())]
            }
        )]
    );
}

/// 撤掉 Vue 行的组合（模拟 0.14）里：界面一半引用 `@ftai/client-vue` 的插件装不上，升级到这样的版本也被拒，插件目录都不变；
/// 正式的 React 插件照常安装、升级与卸载。
#[tokio::test]
async fn vue_clients_are_rejected_at_install_and_upgrade_without_the_vue_row() {
    let Some(Setup {
        installer,
        registry,
        ..
    }) = setup_with(false, &REACT_ROWS).await
    else {
        eprintln!("skipped: node or pnpm not found");
        return;
    };
    let vue = ["@ftai/client-vue", "@ftai/client-app"];
    let react = ["@ftai/client-react", "@ftai/client-app"];
    registry.publish_long_ago(client_plugin("vue-plugin", "1.0.0", &vue));
    registry.publish_long_ago(client_plugin("ui-plugin", "1.0.0", &react));
    registry.publish_long_ago(client_plugin("ui-plugin", "1.1.0", &vue));
    registry.publish_long_ago(client_plugin("ui-plugin", "1.2.0", &react));
    let rejected = |result: Result<(), InstallError>, package: &str| match result {
        Err(InstallError::Rejected(rejection)) => {
            assert_eq!(
                rejection,
                Rejection::ClientUnavailable {
                    packages: vec![(package.to_owned(), vec!["@ftai/client-vue".to_owned()])]
                }
            );
            assert_eq!(rejection.code(), "plugin_client_unavailable");
        }
        other => panic!("{other:?}"),
    };

    // 安装：拒绝，插件目录不变
    installer.install("ok-plugin@1.0.0").await.unwrap();
    let before = plugin_files(&installer);
    rejected(installer.install("vue-plugin").await, "vue-plugin@1.0.0");
    assert_eq!(plugin_files(&installer), before);
    assert!(!installer.dir().join("node_modules/vue-plugin").exists());

    // React 插件装上；升级到界面一半引用 Vue 的版本被拒，装着的仍是原来的版本；再升级到 React 的版本照常
    installer.install("ui-plugin@1.0.0").await.unwrap();
    let before = plugin_files(&installer);
    rejected(
        installer.install("ui-plugin@1.1.0").await,
        "ui-plugin@1.1.0",
    );
    assert_eq!(plugin_files(&installer), before);
    assert_eq!(
        versions(&installer).await,
        vec![
            ("ok-plugin".to_owned(), "1.0.0".to_owned()),
            ("ui-plugin".to_owned(), "1.0.0".to_owned())
        ]
    );
    installer.install("ui-plugin@1.2.0").await.unwrap();
    assert_eq!(
        versions(&installer).await,
        vec![
            ("ok-plugin".to_owned(), "1.0.0".to_owned()),
            ("ui-plugin".to_owned(), "1.2.0".to_owned())
        ]
    );
    installer.uninstall("ui-plugin").await.unwrap();
    assert_eq!(
        versions(&installer).await,
        vec![("ok-plugin".to_owned(), "1.0.0".to_owned())]
    );
    assert!(!installer.dir().join(".staging").exists());
}

/// 0.13 装上的 Vue 插件，桌面端换成撤掉 Vue 行的组合后，启动时的再核对不加载它（带上组合不提供的行），其余插件照常；
/// 插件目录不动。
#[tokio::test]
async fn the_startup_recheck_skips_vue_clients_once_the_vue_row_is_gone() {
    let Some(Setup {
        installer,
        registry,
        ..
    }) = setup(false).await
    else {
        eprintln!("skipped: node or pnpm not found");
        return;
    };
    registry.publish_long_ago(client_plugin("vue-plugin", "1.0.0", &VUE_ROWS));
    installer.install("ok-plugin@1.0.0").await.unwrap();
    installer.install("vue-plugin@1.0.0").await.unwrap();
    let before = plugin_files(&installer);

    let upgraded = Installer::new(
        installer.dir().to_owned(),
        pnpm().unwrap(),
        &registry.url,
        None,
        rows(&REACT_ROWS),
    )
    .unwrap();
    let rechecked = upgraded.recheck().await.unwrap();
    assert_eq!(
        rechecked
            .verified
            .iter()
            .map(|plugin| plugin.name.as_str())
            .collect::<Vec<_>>(),
        ["ok-plugin"]
    );
    assert_eq!(
        rechecked.rejected,
        vec![(
            "vue-plugin".to_owned(),
            Rejection::ClientUnavailable {
                packages: vec![(
                    "vue-plugin@1.0.0".to_owned(),
                    vec!["@ftai/client-vue".to_owned()]
                )]
            }
        )]
    );
    assert_eq!(plugin_files(&upgraded), before);
    assert!(
        upgraded
            .dir()
            .join("node_modules/vue-plugin/package.json")
            .is_file()
    );
}
