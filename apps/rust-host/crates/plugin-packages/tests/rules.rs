//! 门禁的规则，用例照 0.12 的 `@ftai/plugin-package-policy`（tests/pnpmfile.test.ts）与 `@ftai/plugin-contract` 的测试翻过来，
//! 只把「为 FtAi 开发的插件」的标记换成 SDK 2.0 的 `ftai.host` 或 `ftai.client`。

use std::collections::HashMap;
use std::sync::Mutex;

use ftai_plugin_packages::{
    Allowed, CONTRACT_VERSION, ContractCheck, Direct, Lockfile, ManifestSource, Policy, Rejection,
    check_contract, contract_satisfied, recheck, unavailable_rows, verify,
};
use futures::FutureExt;
use futures::future::BoxFuture;
use serde_json::{Value, json};

const REGISTRY: &str = "https://registry.npmjs.org/";
/// 0.13 组合里应用的行（宿主组合清单的 `APP_ROWS`）。
const VUE_ROWS: [&str; 2] = ["@ftai/client-vue", "@ftai/client-app"];
/// 模拟 0.14 的组合：撤掉 Vue 的行，换上 React 的行。
const REACT_ROWS: [&str; 2] = ["@ftai/client-react", "@ftai/client-app"];

fn rows(rows: &[&str]) -> Vec<String> {
    rows.iter().map(|row| (*row).to_owned()).collect()
}

fn plugin(name: &str, version: &str, contract: Value) -> Value {
    json!({ "name": name, "version": version, "ftai": { "host": "./lib/index.js", "contract": contract } })
}

#[test]
fn contract_follows_semver_caret() {
    let check = |contract: &str, implemented: &str| {
        check_contract(&plugin("x", "1.0.0", json!(contract)), implemented).unwrap()
    };
    assert_eq!(check("^2.0.0", "2.0.0"), ContractCheck::Ok);
    assert_eq!(check("^2.2.0", "2.4.1"), ContractCheck::Ok);
    assert_eq!(check("^2.3.0", "2.2.9"), ContractCheck::Incompatible);
    assert_eq!(check("^1.0.0", "2.0.0"), ContractCheck::Incompatible);
    assert_eq!(check("^3.0.0", "2.9.0"), ContractCheck::Incompatible);
    // 0.x 不越过最左边的非零位
    assert_eq!(check("^0.3.1", "0.3.4"), ContractCheck::Ok);
    assert_eq!(check("^0.3.1", "0.4.0"), ContractCheck::Incompatible);
    assert_eq!(check("^0.0.3", "0.0.4"), ContractCheck::Incompatible);
}

/// 插件市场按服务端记下的范围判断：与核对 package.json 同一套规则，写法不对时不能装。
#[test]
fn market_ranges_follow_the_same_rules() {
    for (range, implemented) in [
        ("^2.0.0", "2.0.0"),
        ("^2.2.0", "2.4.1"),
        ("^0.3.1", "0.3.4"),
    ] {
        assert!(
            contract_satisfied(range, implemented),
            "{range} {implemented}"
        );
        assert_eq!(
            check_contract(&plugin("x", "1.0.0", json!(range)), implemented).unwrap(),
            ContractCheck::Ok
        );
    }
    for (range, implemented) in [
        ("^2.3.0", "2.2.9"),
        ("^1.0.0", "2.0.0"),
        ("^0.0.3", "0.0.4"),
        (">=2.0.0", "2.0.0"),
        ("2.0.0", "2.0.0"),
        ("^2.0", "2.0.0"),
        ("^2.0.0", "bad"),
    ] {
        assert!(
            !contract_satisfied(range, implemented),
            "{range} {implemented}"
        );
    }
}

#[test]
fn contract_requires_a_half_and_a_caret_range() {
    for contract in [
        json!(1),
        json!("2.0.0"),
        json!(">=2.0.0"),
        json!("^2.0"),
        json!("~2.0.0"),
        json!("^2.0.0-beta.1"),
        json!("^+2.0.0"),
        Value::Null,
    ] {
        assert_eq!(
            check_contract(&plugin("x", "1.0.0", contract.clone()), "2.0.0").unwrap(),
            ContractCheck::Unsupported,
            "{contract}"
        );
    }
    for manifest in [
        json!({ "ftai": { "contract": "^2.0.0" } }),
        json!({ "ftai": { "host": "", "contract": "^2.0.0" } }),
        json!({ "ftai": { "host": 1, "contract": "^2.0.0" } }),
        json!({ "ftai": { "client": {}, "contract": "^2.0.0" } }),
        json!({ "ftai": { "client": "./lib/client.js", "contract": "^2.0.0" } }),
        // 0.12 的插件：有 dsh.bundle 没有 ftai.host
        json!({ "dsh": { "bundle": { "patch": "./cordis.patch.yml" } }, "ftai": { "contract": "^1.0.0" } }),
        Value::Null,
    ] {
        assert_eq!(
            check_contract(&manifest, "2.0.0").unwrap(),
            ContractCheck::Unsupported,
            "{manifest}"
        );
    }
    // 只有界面一半的插件也是插件
    assert_eq!(
        check_contract(
            &json!({ "ftai": { "client": { "entry": "./lib/client.js" }, "contract": "^2.0.0" } }),
            "2.0.0"
        )
        .unwrap(),
        ContractCheck::Ok
    );
    // 实现的契约版本写错时报错，而不是放行
    assert!(check_contract(&plugin("x", "1.0.0", json!("^2.0.0")), "v2").is_err());
}

#[test]
fn implemented_contract_is_the_sdk_version() {
    let sdk: Value = serde_json::from_str(
        &std::fs::read_to_string(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../../../packages/plugin-sdk/package.json"
        ))
        .unwrap(),
    )
    .unwrap();
    assert_eq!(sdk["version"], CONTRACT_VERSION);
}

/// 插件目录的 lockfile：`direct` 是直接依赖（lockfile 里的版本写法），`packages` 是 `名字@版本` → resolution 的 YAML。
fn lockfile(direct: &[(&str, &str)], packages: &[(&str, &str)]) -> Lockfile {
    let mut yaml = String::from("lockfileVersion: '9.0'\nimporters:\n  .:\n    dependencies:\n");
    for (name, version) in direct {
        yaml.push_str(&format!(
            "      '{name}':\n        specifier: '{version}'\n        version: '{version}'\n"
        ));
    }
    yaml.push_str("packages:\n");
    let mut empty = true;
    // 直接依赖默认来自注册表、带哈希
    for (name, version) in direct {
        if version.starts_with(|ch: char| ch.is_ascii_digit()) {
            let version = version.split('(').next().unwrap();
            yaml.push_str(&format!(
                "  '{name}@{version}':\n    resolution: {{integrity: sha512-{name}}}\n"
            ));
            empty = false;
        }
    }
    for (key, resolution) in packages {
        yaml.push_str(&format!("  '{key}':\n    resolution: {resolution}\n"));
        empty = false;
    }
    if empty {
        yaml.push_str("  {}\n");
    }
    Lockfile::parse(&yaml).unwrap()
}

/// 假的源：按「包名/版本」给 package.json，记下每个请求。
#[derive(Default)]
struct Manifests {
    known: HashMap<String, Value>,
    requests: Mutex<Vec<String>>,
}

impl Manifests {
    fn with(mut self, manifest: Value) -> Self {
        let key = format!(
            "{}/{}",
            manifest["name"].as_str().unwrap(),
            manifest["version"].as_str().unwrap()
        );
        self.known.insert(key, manifest);
        self
    }

    fn requests(&self) -> Vec<String> {
        self.requests.lock().unwrap().clone()
    }
}

impl ManifestSource for Manifests {
    fn manifest(&self, plugin: &Direct) -> BoxFuture<'_, anyhow::Result<Value>> {
        let key = format!(
            "{}/{}",
            plugin.name,
            plugin.version.as_deref().unwrap_or_default()
        );
        self.requests.lock().unwrap().push(key.clone());
        let found = self.known.get(&key).cloned();
        async move { found.ok_or_else(|| anyhow::anyhow!("HTTP 404")) }.boxed()
    }
}

fn policy() -> Policy {
    Policy::new("https://registry.npmjs.org", None, "2.1.0", rows(&VUE_ROWS)).unwrap()
}

/// 同 [`policy`]，组合提供的是 `app_rows`。
fn policy_with(app_rows: &[&str]) -> Policy {
    Policy::new(REGISTRY, None, "2.1.0", rows(app_rows)).unwrap()
}

/// 带界面一半的插件，界面一半引用 `external` 里的行；`host` 为 false 时只有界面一半。
fn client_plugin(name: &str, contract: &str, host: bool, external: &[&str]) -> Value {
    let mut manifest = json!({
        "name": name,
        "version": "1.0.0",
        "ftai": { "client": { "entry": "./lib/client.js", "external": external }, "contract": contract },
    });
    if host {
        manifest["ftai"]["host"] = json!("./lib/index.js");
    }
    manifest
}

#[tokio::test]
async fn plugins_with_ftai_host_and_a_satisfied_contract_pass() {
    let manifests = Manifests::default().with(plugin("@ftai/hello", "1.0.0", json!("^2.0.0")));
    let lock = lockfile(
        &[("@ftai/hello", "1.0.0(zod@4.0.0)")],
        &[("zod@4.0.0", "{integrity: sha512-zod}")],
    );
    let verified = verify(&lock, &policy(), &manifests).await.unwrap();
    assert_eq!(verified.len(), 1);
    assert_eq!(verified[0].name, "@ftai/hello");
    assert_eq!(verified[0].version, "1.0.0");
    // 传递依赖不查契约
    assert_eq!(manifests.requests(), ["@ftai/hello/1.0.0"]);
}

#[tokio::test]
async fn missing_fields_bad_ranges_and_unreachable_manifests_are_unsupported() {
    let manifests = Manifests::default()
        .with(json!({ "name": "plain", "version": "1.0.0", "ftai": { "host": "./index.js" } }))
        .with(json!({ "name": "bundle-only", "version": "1.0.0", "dsh": { "bundle": {} }, "ftai": { "contract": "^2.0.0" } }))
        .with(plugin("integer", "1.0.0", json!(2)))
        .with(plugin("future", "1.0.0", json!("^3.0.0")))
        .with(plugin("ok", "1.0.0", json!("^2.0.0")));
    let lock = lockfile(
        &[
            ("plain", "1.0.0"),
            ("bundle-only", "1.0.0"),
            ("integer", "1.0.0"),
            ("future", "1.0.0"),
            ("ok", "1.0.0"),
            ("gone", "1.0.0"),
        ],
        &[],
    );
    let rejection = verify(&lock, &policy(), &manifests).await.unwrap_err();
    assert_eq!(rejection.code(), "plugin_unsupported");
    assert_eq!(
        rejection.to_string(),
        "plugin_unsupported: plain@1.0.0, bundle-only@1.0.0, integer@1.0.0, gone@1.0.0 (HTTP 404)"
    );
}

#[tokio::test]
async fn unsatisfied_ranges_are_incompatible_with_the_required_range() {
    let manifests = Manifests::default()
        .with(plugin("newer", "1.0.0", json!("^2.3.0")))
        .with(plugin("next-major", "1.0.0", json!("^3.0.0")))
        .with(plugin("ok", "1.0.0", json!("^2.1.0")));
    let lock = lockfile(
        &[("newer", "1.0.0"), ("next-major", "1.0.0"), ("ok", "1.0.0")],
        &[],
    );
    let rejection = verify(&lock, &policy(), &manifests).await.unwrap_err();
    assert_eq!(
        rejection,
        Rejection::Incompatible {
            packages: vec![
                ("newer@1.0.0".to_owned(), "^2.3.0".to_owned()),
                ("next-major@1.0.0".to_owned(), "^3.0.0".to_owned())
            ]
        }
    );
}

/// 界面一半引用的行只与组合给的那一组比对：不看包名，也不把「没写 client-react」当成 Vue。
#[test]
fn client_halves_may_reference_only_the_rows_the_composition_provides() {
    let unavailable =
        |manifest: Value, app_rows: &[&str]| unavailable_rows(&manifest, &rows(app_rows));
    let vue = client_plugin(
        "vue",
        "^2.0.0",
        true,
        &["@ftai/client-vue", "@ftai/client-app"],
    );
    let react = client_plugin(
        "react",
        "^2.0.0",
        false,
        &["@ftai/client-react", "@ftai/client-app"],
    );
    assert_eq!(unavailable(vue.clone(), &REACT_ROWS), ["@ftai/client-vue"]);
    assert_eq!(unavailable(vue, &VUE_ROWS), Vec::<String>::new());
    assert_eq!(
        unavailable(react.clone(), &REACT_ROWS),
        Vec::<String>::new()
    );
    assert_eq!(unavailable(react, &VUE_ROWS), ["@ftai/client-react"]);
    // 只引用应用本身、或不引用任何行的界面一半，以及没有界面一半的插件，哪个组合都可以
    for app_rows in [&REACT_ROWS, &VUE_ROWS] {
        for manifest in [
            client_plugin("app-only", "^2.0.0", false, &["@ftai/client-app"]),
            client_plugin("plain-js", "^2.0.0", false, &[]),
            json!({ "name": "no-external", "ftai": { "client": { "entry": "./c.js" }, "contract": "^2.0.0" } }),
            plugin("host-only", "1.0.0", json!("^2.0.0")),
        ] {
            assert_eq!(
                unavailable(manifest.clone(), app_rows),
                Vec::<String>::new(),
                "{manifest}"
            );
        }
    }
}

/// 组合撤掉 Vue 的行后，界面一半引用它的 ^2.0.0 插件安装时被拒（两半都有的与只有界面一半的一样），参数是「包名@版本」
/// 与组合不提供的行；同一份 lockfile 在仍提供 Vue 的 0.13 组合里照常通过。
#[tokio::test]
async fn vue_clients_are_rejected_where_the_composition_drops_the_vue_row() {
    let manifests = Manifests::default()
        .with(client_plugin(
            "vue-both",
            "^2.0.0",
            true,
            &["@ftai/client-vue", "@ftai/client-app"],
        ))
        .with(client_plugin(
            "vue-ui",
            "^2.0.0",
            false,
            &["@ftai/client-vue"],
        ))
        .with(plugin("host-only", "1.0.0", json!("^2.0.0")))
        .with(client_plugin(
            "app-only",
            "^2.0.0",
            false,
            &["@ftai/client-app"],
        ));
    let lock = lockfile(
        &[
            ("vue-both", "1.0.0"),
            ("vue-ui", "1.0.0"),
            ("host-only", "1.0.0"),
            ("app-only", "1.0.0"),
        ],
        &[],
    );
    let rejection = verify(&lock, &policy_with(&REACT_ROWS), &manifests)
        .await
        .unwrap_err();
    assert_eq!(
        rejection,
        Rejection::ClientUnavailable {
            packages: vec![
                (
                    "vue-both@1.0.0".to_owned(),
                    vec!["@ftai/client-vue".to_owned()]
                ),
                (
                    "vue-ui@1.0.0".to_owned(),
                    vec!["@ftai/client-vue".to_owned()]
                ),
            ]
        }
    );
    assert_eq!(rejection.code(), "plugin_client_unavailable");
    assert_eq!(rejection.packages(), ["vue-both@1.0.0", "vue-ui@1.0.0"]);
    assert_eq!(rejection.rows(), Some(vec!["@ftai/client-vue".to_owned()]));
    assert_eq!(
        rejection.to_string(),
        "plugin_client_unavailable: vue-both@1.0.0 (@ftai/client-vue), vue-ui@1.0.0 (@ftai/client-vue)"
    );
    assert_eq!(verify(&lock, &policy(), &manifests).await.unwrap().len(), 4);
}

/// 正式的 React 插件、纯宿主插件与只引用应用本身的普通 JS 界面，在 0.14 的组合里照常通过。
#[tokio::test]
async fn react_clients_host_only_plugins_and_plain_clients_pass_without_the_vue_row() {
    let manifests = Manifests::default()
        .with(client_plugin(
            "react-both",
            "^2.0.0",
            true,
            &["@ftai/client-react", "@ftai/client-app"],
        ))
        .with(plugin("host-only", "1.0.0", json!("^2.0.0")))
        .with(client_plugin(
            "app-only",
            "^2.0.0",
            false,
            &["@ftai/client-app"],
        ))
        .with(client_plugin("plain-js", "^2.0.0", false, &[]));
    let lock = lockfile(
        &[
            ("react-both", "1.0.0"),
            ("host-only", "1.0.0"),
            ("app-only", "1.0.0"),
            ("plain-js", "1.0.0"),
        ],
        &[],
    );
    let verified = verify(&lock, &policy_with(&REACT_ROWS), &manifests)
        .await
        .unwrap();
    assert_eq!(
        verified
            .iter()
            .map(|plugin| plugin.name.as_str())
            .collect::<Vec<_>>(),
        ["react-both", "host-only", "app-only", "plain-js"]
    );
    // 0.13 的组合不提供 React 的行
    let rejection = verify(&lock, &policy(), &manifests).await.unwrap_err();
    assert_eq!(
        rejection.rows(),
        Some(vec!["@ftai/client-react".to_owned()])
    );
}

/// 0.12 的规则不变：不是为 FtAi 开发的、契约范围不满足的照旧报 unsupported 与 incompatible，哪怕界面一半也引用了组合
/// 不提供的行；这一项只核对契约满足的插件，最后报出。
#[tokio::test]
async fn older_rules_are_reported_first() {
    let manifests = Manifests::default()
        .with(client_plugin(
            "old-vue",
            "^1.0.0",
            true,
            &["@ftai/client-vue"],
        ))
        .with(client_plugin(
            "bad-range",
            "2.0.0",
            true,
            &["@ftai/client-vue"],
        ))
        .with(client_plugin(
            "vue-ui",
            "^2.0.0",
            false,
            &["@ftai/client-vue"],
        ));
    let react = policy_with(&REACT_ROWS);
    let incompatible = lockfile(&[("old-vue", "1.0.0"), ("vue-ui", "1.0.0")], &[]);
    assert_eq!(
        verify(&incompatible, &react, &manifests).await.unwrap_err(),
        Rejection::Incompatible {
            packages: vec![("old-vue@1.0.0".to_owned(), "^1.0.0".to_owned())]
        }
    );
    let unsupported = lockfile(
        &[
            ("bad-range", "1.0.0"),
            ("old-vue", "1.0.0"),
            ("vue-ui", "1.0.0"),
        ],
        &[],
    );
    assert_eq!(
        verify(&unsupported, &react, &manifests).await.unwrap_err(),
        Rejection::Unsupported {
            packages: vec!["bad-range@1.0.0".to_owned()]
        }
    );
    // 启动时的再核对逐个给出结论，旧规则的同样不变
    let rechecked = recheck(
        &lockfile(
            &[
                ("old-vue", "1.0.0"),
                ("vue-ui", "1.0.0"),
                ("bad-range", "1.0.0"),
            ],
            &[],
        ),
        &react,
        &manifests,
    )
    .await;
    assert_eq!(
        rechecked
            .rejected
            .iter()
            .map(|(name, rejection)| (name.as_str(), rejection.code()))
            .collect::<Vec<_>>(),
        [
            ("old-vue", "plugin_incompatible"),
            ("vue-ui", "plugin_client_unavailable"),
            ("bad-range", "plugin_unsupported"),
        ]
    );
}

/// 启动时的再核对：0.13 装上的 Vue 插件在撤掉 Vue 行的组合里不加载（带上组合不提供的行），其余插件照常。
#[tokio::test]
async fn the_startup_recheck_skips_only_the_vue_clients() {
    let manifests = Manifests::default()
        .with(client_plugin(
            "vue-both",
            "^2.0.0",
            true,
            &["@ftai/client-vue", "@ftai/client-app"],
        ))
        .with(plugin("host-only", "1.0.0", json!("^2.0.0")))
        .with(client_plugin(
            "react-ui",
            "^2.0.0",
            false,
            &["@ftai/client-react", "@ftai/client-app"],
        ));
    let lock = lockfile(
        &[
            ("vue-both", "1.0.0"),
            ("host-only", "1.0.0"),
            ("react-ui", "1.0.0"),
        ],
        &[],
    );
    let rechecked = recheck(&lock, &policy_with(&REACT_ROWS), &manifests).await;
    assert_eq!(
        rechecked
            .verified
            .iter()
            .map(|plugin| plugin.name.as_str())
            .collect::<Vec<_>>(),
        ["host-only", "react-ui"]
    );
    assert_eq!(
        rechecked.rejected,
        vec![(
            "vue-both".to_owned(),
            Rejection::ClientUnavailable {
                packages: vec![(
                    "vue-both@1.0.0".to_owned(),
                    vec!["@ftai/client-vue".to_owned()]
                )]
            }
        )]
    );
}

#[tokio::test]
async fn non_registry_sources_are_rejected_before_any_manifest_request() {
    let manifests = Manifests::default();
    let lock = lockfile(
        &[
            ("local", "link:../local"),
            ("alias", "@real/pkg@1.0.0"),
            ("ok", "1.0.0"),
        ],
        &[
            (
                "from-git@1.0.0",
                "{type: git, repo: 'https://example.com/x.git', commit: abc}",
            ),
            ("from-dir@1.0.0", "{type: directory, directory: ../x}"),
            ("no-hash@1.0.0", "{}"),
            (
                "remote@1.0.0",
                "{integrity: sha512-r, tarball: 'https://example.com/remote.tgz'}",
            ),
            (
                "mirrored@1.0.0",
                "{integrity: sha512-m, tarball: 'https://registry.npmjs.org/mirrored/-/mirrored-1.0.0.tgz'}",
            ),
        ],
    );
    let rejection = verify(&lock, &policy(), &manifests).await.unwrap_err();
    assert_eq!(
        rejection.to_string(),
        "package_not_allowed: from-git@1.0.0, from-dir@1.0.0, no-hash@1.0.0, remote@1.0.0, local, alias"
    );
    assert!(manifests.requests().is_empty());
}

/// 插件目录里装着本地包文件 `tarballs/od-0.1.0-abc.tgz` 的 lockfile（pnpm 11 实际写法），它依赖源上的 `helper`。
/// `extra` 加在包表之后。
fn local_lockfile(tarball: &str, resolution: &str, extra: &str) -> Lockfile {
    Lockfile::parse(&format!(
        "lockfileVersion: '9.0'
importers:
  .:
    dependencies:
      '@acme/od':
        specifier: file:{tarball}
        version: file:{tarball}
packages:
  '@acme/od@file:{tarball}':
    resolution: {resolution}
    version: 0.1.0
  helper@1.0.0:
    resolution: {{integrity: sha512-helper}}
{extra}snapshots:
  '@acme/od@file:{tarball}':
    dependencies:
      helper: 1.0.0
  helper@1.0.0: {{}}
"
    ))
    .unwrap()
}

/// 本地包文件只在开了 `local_tarballs` 的插件目录（profile）里放行，且只放行 `tarballs/` 下、直接安装的插件本身。
#[tokio::test]
async fn local_tarballs_are_only_allowed_for_the_plugin_itself_when_enabled() {
    const TARBALL: &str = "tarballs/acme-od-0.1.0-abc.tgz";
    let resolution = format!("{{integrity: sha512-od, tarball: 'file:{TARBALL}'}}");
    let manifests = Manifests::default().with(plugin("@acme/od", "0.1.0", json!("^2.0.0")));
    let lock = local_lockfile(TARBALL, &resolution, "");
    assert_eq!(lock.direct[0].version.as_deref(), Some("0.1.0"));
    assert_eq!(lock.direct[0].tarball.as_deref(), Some(TARBALL));
    // 用户的插件目录照旧不收
    assert_eq!(
        verify(&lock, &policy(), &manifests)
            .await
            .unwrap_err()
            .code(),
        "package_not_allowed"
    );
    let local = Policy {
        local_tarballs: true,
        ..policy()
    };
    let verified = verify(&lock, &local, &manifests).await.unwrap();
    assert_eq!(verified[0].name, "@acme/od");
    assert_eq!(verified[0].version, "0.1.0");
    assert_eq!(manifests.requests(), ["@acme/od/0.1.0"]);
    assert_eq!(recheck(&lock, &local, &manifests).await.verified.len(), 1);

    let rejected = |lock: Lockfile| {
        let (local, manifests) = (local.clone(), &manifests);
        async move { verify(&lock, &local, manifests).await.unwrap_err().code() }
    };
    // 不在 `tarballs/` 下的包文件
    let outside = "../acme-od-0.1.0.tgz";
    assert_eq!(
        rejected(local_lockfile(
            outside,
            &format!("{{integrity: sha512-od, tarball: 'file:{outside}'}}"),
            ""
        ))
        .await,
        "package_not_allowed"
    );
    // 没有完整性哈希，或包文件与键里写的不是同一个
    assert_eq!(
        rejected(local_lockfile(
            TARBALL,
            &format!("{{tarball: 'file:{TARBALL}'}}"),
            ""
        ))
        .await,
        "package_not_allowed"
    );
    assert_eq!(
        rejected(local_lockfile(
            TARBALL,
            "{integrity: sha512-od, tarball: 'file:tarballs/other.tgz'}",
            ""
        ))
        .await,
        "package_not_allowed"
    );
    // 依赖的包是本地包文件：只放行插件本身
    assert_eq!(
        rejected(local_lockfile(
            TARBALL,
            &resolution,
            "  dep@file:tarballs/dep.tgz:\n    resolution: {integrity: sha512-dep, tarball: 'file:tarballs/dep.tgz'}\n    version: 1.0.0\n"
        ))
        .await,
        "package_not_allowed"
    );
    // 开了白名单：本地包文件不在其中
    let allowlisted = Policy {
        allowlist: Some(vec![Allowed {
            name: "helper".into(),
            version: "1.0.0".into(),
            integrity: "sha512-helper".into(),
        }]),
        ..local.clone()
    };
    assert_eq!(
        verify(&lock, &allowlisted, &manifests)
            .await
            .unwrap_err()
            .code(),
        "package_not_allowed"
    );
}

#[tokio::test]
async fn allowlist_matches_name_version_and_integrity() {
    let allowed = vec![Allowed {
        name: "@ftai/hello".into(),
        version: "1.0.0".into(),
        integrity: "sha512-@ftai/hello".into(),
    }];
    let policy = Policy::new(REGISTRY, Some(allowed), "2.0.0", rows(&VUE_ROWS)).unwrap();
    let manifests = Manifests::default().with(plugin("@ftai/hello", "1.0.0", json!("^2.0.0")));
    assert!(
        verify(
            &lockfile(&[("@ftai/hello", "1.0.0")], &[]),
            &policy,
            &manifests
        )
        .await
        .is_ok()
    );
    let newer = verify(
        &lockfile(&[("@ftai/hello", "1.1.0")], &[]),
        &policy,
        &manifests,
    )
    .await
    .unwrap_err();
    assert_eq!(newer.to_string(), "package_not_allowed: @ftai/hello@1.1.0");
    // 同一个版本换了包文件（哈希不同）
    let tampered = verify(
        &lockfile(&[], &[("@ftai/hello@1.0.0", "{integrity: sha512-other}")]),
        &policy,
        &manifests,
    )
    .await
    .unwrap_err();
    assert_eq!(
        tampered.to_string(),
        "package_not_allowed: @ftai/hello@1.0.0"
    );
    // 开启白名单却拉不到：调用方给空表，一律拒绝
    let empty = Policy::new(REGISTRY, Some(Vec::new()), "2.0.0", rows(&VUE_ROWS)).unwrap();
    assert_eq!(
        verify(
            &lockfile(&[("@ftai/hello", "1.0.0")], &[]),
            &empty,
            &manifests
        )
        .await
        .unwrap_err()
        .code(),
        "package_not_allowed"
    );
}

#[test]
fn policy_requires_an_http_registry() {
    assert!(Policy::new("file:///x", None, "2.0.0", Vec::new()).is_err());
    assert_eq!(
        Policy::new("http://127.0.0.1:4873", None, "2.0.0", Vec::new())
            .unwrap()
            .registry,
        "http://127.0.0.1:4873/"
    );
}

#[test]
fn malformed_lockfiles_are_errors() {
    assert!(Lockfile::parse("lockfileVersion: '9.0'\n").is_err());
    assert!(Lockfile::parse(": :").is_err());
}

/// pnpm 11 实际写出的 lockfile（插件目录装了一个包时，节选）。
const PNPM_LOCKFILE: &str = r#"lockfileVersion: '9.0'

settings:
  autoInstallPeers: true
  excludeLinksFromLockfile: false

importers:

  .:
    dependencies:
      cordis:
        specifier: 4.0.0-rc.12
        version: 4.0.0-rc.12

packages:

  '@standard-schema/spec@1.1.0':
    resolution: {integrity: sha512-l2aFy5jALhniG5HgqrD6jXLi/rUWrKvqN/qJx6yoJsgKhblVd+iqqU4RCXavm/jPityDo5TCvKMnpjKnOriy0w==}

  cordis@4.0.0-rc.12:
    resolution: {integrity: sha512-/ZtRivYxr5sffTULPewHuX5kEy5sWi8oADHSpnt0KjAd8uKRIj+kv4fh3lxtutIfVlgwJVFVXWOQp/gYa+kIOQ==}
    hasBin: true
    peerDependencies:
      '@cordisjs/plugin-include': ^1.2.0
    peerDependenciesMeta:
      '@cordisjs/plugin-include':
        optional: true

snapshots:

  '@standard-schema/spec@1.1.0': {}
"#;

#[test]
fn parses_a_pnpm_lockfile() {
    let lock = Lockfile::parse(PNPM_LOCKFILE).unwrap();
    assert_eq!(
        lock.packages
            .iter()
            .map(|(id, _)| id.as_str())
            .collect::<Vec<_>>(),
        ["@standard-schema/spec@1.1.0", "cordis@4.0.0-rc.12"]
    );
    assert!(lock.packages.iter().all(|(_, resolution)| {
        resolution.kind.is_none()
            && resolution
                .integrity
                .as_deref()
                .is_some_and(|hash| hash.starts_with("sha512-"))
    }));
    assert_eq!(lock.direct.len(), 1);
    assert_eq!(lock.direct[0].name, "cordis");
    assert_eq!(lock.direct[0].version.as_deref(), Some("4.0.0-rc.12"));
}

#[test]
fn plugins_of_a_package_are_paths_inside_it_with_their_config() {
    use ftai_plugin_packages::{HostRow, host_rows};
    let dir = std::path::Path::new("/plugins/node_modules/x");
    let manifest = json!({
        "name": "x",
        "ftai": {
            "host": "./lib/index.js",
            "plugins": [{ "entry": "./lib/a.js", "config": { "n": 1 } }, { "entry": "./lib/b.js" }],
        },
    });
    assert_eq!(
        host_rows(dir, &manifest).unwrap(),
        vec![
            HostRow {
                entry: dir.join("./lib/a.js").to_string_lossy().into_owned(),
                config: json!({ "n": 1 }),
            },
            HostRow {
                entry: dir.join("./lib/b.js").to_string_lossy().into_owned(),
                config: Value::Null,
            },
        ]
    );
    assert_eq!(host_rows(dir, &json!({ "name": "x" })).unwrap(), vec![]);
    for (manifest, message) in [
        // 没有入口就没有地方挂这些行
        (json!({ "ftai": { "plugins": [] } }), "needs ftai.host"),
        (
            json!({ "ftai": { "host": "./i.js", "plugins": {} } }),
            "must be an array",
        ),
        (
            json!({ "ftai": { "host": "./i.js", "plugins": ["./a.js"] } }),
            "must be an object",
        ),
        (
            json!({ "ftai": { "host": "./i.js", "plugins": [{}] } }),
            "has no entry",
        ),
        (
            json!({ "ftai": { "host": "./i.js", "plugins": [{ "entry": "../a.js" }] } }),
            "inside the package",
        ),
        // 0.12 的 `id`、`disabled`、`name` 是改别的行用的，不允许覆盖其他插件
        (
            json!({ "ftai": { "host": "./i.js", "plugins": [{ "entry": "./a.js", "id": "tools" }] } }),
            "unknown field",
        ),
    ] {
        let error = host_rows(dir, &manifest).unwrap_err().to_string();
        assert!(error.contains(message), "{manifest}: {error}");
    }
}

#[test]
fn halves_are_paths_inside_the_package() {
    use ftai_plugin_packages::{ClientHalf, client_half, host_entry};
    let dir = std::path::Path::new("/plugins/node_modules/x");
    let manifest = json!({
        "name": "x",
        "ftai": {
            "host": "./lib/index.js",
            "client": { "entry": "./lib/client.js", "external": ["@ftai/client-vue"] },
        },
    });
    assert_eq!(
        host_entry(dir, &manifest).unwrap(),
        Some(dir.join("./lib/index.js"))
    );
    assert_eq!(
        client_half(dir, &manifest).unwrap(),
        Some(ClientHalf {
            entry: dir.join("./lib/client.js"),
            external: vec!["@ftai/client-vue".into()],
        })
    );
    // 只有一半时另一半为 None
    assert_eq!(host_entry(dir, &json!({ "name": "x" })).unwrap(), None);
    assert_eq!(client_half(dir, &json!({ "name": "x" })).unwrap(), None);
    for manifest in [
        json!({ "ftai": { "host": "../outside.js" } }),
        json!({ "ftai": { "host": "/abs.js" } }),
        json!({ "ftai": { "host": 1 } }),
        json!({ "ftai": { "client": { "entry": "../client.js" } } }),
        json!({ "ftai": { "client": { "entry": "" } } }),
        json!({ "ftai": { "client": {} } }),
        json!({ "ftai": { "client": { "entry": "./c.js", "external": "vue" } } }),
        json!({ "ftai": { "client": { "entry": "./c.js", "external": [1] } } }),
    ] {
        let host = host_entry(dir, &manifest);
        let client = client_half(dir, &manifest);
        assert!(host.is_err() || client.is_err(), "{manifest}");
    }
}

/// 契约 ^2.3.0 起的插件要写对能力声明（docs/rust-host/plugin-capabilities.md）：不是字符串的列表、有本版本不认识的能力名时
/// 拒绝，参数是「包名@版本」与原因；写对的与更早契约的照常通过，更早契约的不看这一项。
#[tokio::test]
async fn malformed_capability_declarations_are_rejected() {
    let declaring = |name: &str, capabilities: Value| {
        let mut manifest = plugin(name, "1.0.0", json!("^2.3.0"));
        manifest["ftai"]["capabilities"] = capabilities;
        manifest
    };
    let mut older = plugin("older", "1.0.0", json!("^2.2.0"));
    older["ftai"]["capabilities"] = json!(["nope"]);
    let manifests = Manifests::default()
        .with(declaring(
            "typo",
            json!(["approval.answer", "aproval.observe"]),
        ))
        .with(declaring("scalar", json!("tools.intercept")))
        .with(declaring(
            "fine",
            json!(["tools.intercept", "approval.answer"]),
        ))
        .with(older);
    let policy = Policy::new(REGISTRY, None, "2.3.0", rows(&REACT_ROWS)).unwrap();
    let lock = lockfile(
        &[
            ("typo", "1.0.0"),
            ("scalar", "1.0.0"),
            ("fine", "1.0.0"),
            ("older", "1.0.0"),
        ],
        &[],
    );
    let rejection = verify(&lock, &policy, &manifests).await.unwrap_err();
    assert_eq!(rejection.code(), "plugin_capabilities_invalid");
    assert_eq!(
        rejection.packages(),
        [
            "typo@1.0.0 (unknown capability `aproval.observe`)",
            "scalar@1.0.0 (ftai.capabilities is not a list of strings)",
        ]
    );
    let lock = lockfile(&[("fine", "1.0.0"), ("older", "1.0.0")], &[]);
    assert_eq!(verify(&lock, &policy, &manifests).await.unwrap().len(), 2);
}
