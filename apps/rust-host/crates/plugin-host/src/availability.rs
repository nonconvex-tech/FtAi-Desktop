//! 功能的远程开关：受管控的一方功能行（宿主组合里标了 `gated` 的）能不能用，由服务端按账号、
//! 版本与平台算好下发，管理端在配置中心改。
//!
//! - 拉取：账号恢复之后、登录主体变化时各拉一次，之后每 [`REFRESH_INTERVAL`] 一次，经账号插件发出；
//! - 缓存：结果连同登录主体记在插件目录的 [`AVAILABILITY_FILE`]。拉取失败或离线时沿用，服务端明确拒绝这个账号时不沿用；从没拉到过时按不可用。宿主组合核心
//!   插件之前按缓存决定哪些行不启用（[`cached_unavailable`]），不会先连上服务端再断开；
//! - 主体与缓存的不同（换了账号）时这几行先按不可用，拉到这个账号的结果为止；
//! - 远程停用与用户在详情页里关掉（`disabled.json`）是两份记录：生效的停用是两者之并，远程恢复后回到用户自己的选择；
//! - 宿主登记的能力键（[`crate::capability_keys`]，如 `@ftai/browser-extension`）不是插件行，同受管控行一起拉取、缓存、推给界面，
//!   结果另写进宿主层的那一份给核心插件跟随；安装说明强制开 / 关的键盖上固定值（缓存里记的仍是服务端的结果）。

use std::collections::{BTreeMap, HashSet};
use std::path::Path;
use std::sync::Arc;
use std::time::Duration;

use ftai_atomic_write::{Loaded, Rejected, WriteOptions, load, write_file_atomic};
use ftai_framework::Context;
use ftai_plugin_ftai_account::http::may_use_last_known;
use ftai_plugin_ftai_account::{FtaiAccount, SubjectChanged};
use ftai_remote::{Remote, RemoteError};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use ts_rs::TS;

use crate::TsPlugins;

pub(crate) const AVAILABILITY_FILE: &str = "availability.json";
/// 定时重拉的间隔。
const REFRESH_INTERVAL: Duration = Duration::from_secs(15 * 60);

/// 一个受管控功能的可用性。
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct FeatureAvailability {
    /// 当前账号、版本与平台能不能用；不能用时整行停用，「功能」页不列。
    pub available: bool,
    /// 配置的受众只有内部用户：入口与页标题旁显示「内部」标记。
    pub internal_only: bool,
}

/// 受管控的行（包名）与能力键 → 可用性；每个受管控的行与能力键都有一项。
pub type Availability = BTreeMap<String, FeatureAvailability>;

/// 登录主体（用户 id 与公司），未登录为 None。
type Subject = Option<(String, Option<String>)>;

/// 上一次拉到的结果与它属于的主体。
#[derive(Serialize, Deserialize)]
struct Cached {
    subject: Subject,
    features: Availability,
}

/// 服务端响应里的一项（`internal_only` 是服务端的写法）。
#[derive(Deserialize)]
struct Served {
    available: bool,
    internal_only: bool,
}

#[derive(Deserialize)]
struct Response {
    features: BTreeMap<String, Served>,
}

/// 读不到或读不懂时当作没有缓存（按不可用）；坏掉的文件留底。
fn read_cache(dir: &Path) -> Option<Cached> {
    let parse =
        |bytes: &[u8]| serde_json::from_slice(bytes).map_err(|e| Rejected::Corrupt(e.to_string()));
    match load(&dir.join(AVAILABILITY_FILE), parse) {
        Loaded::Ok(cached) => Some(cached),
        Loaded::Missing | Loaded::Recovered { .. } | Loaded::ReadOnly(_) => None,
    }
}

fn write_cache(dir: &Path, cached: &Cached) -> anyhow::Result<()> {
    write_file_atomic(
        &dir.join(AVAILABILITY_FILE),
        &serde_json::to_vec_pretty(cached)?,
        WriteOptions {
            mode: 0o644,
            dir_mode: None,
        },
    )?;
    Ok(())
}

/// 只留受管控的行，缺的按不可用：配置里没写到的功能不可用。
fn restrict<'a>(gated: impl IntoIterator<Item = &'a str>, features: &Availability) -> Availability {
    gated
        .into_iter()
        .map(|name| {
            let availability = features.get(name).copied().unwrap_or_default();
            (name.to_owned(), availability)
        })
        .collect()
}

/// 启动时按缓存不能用的受管控行，宿主据此不启用它们绑的核心插件。不看主体：组合时还不知道是谁登录，换了账号的情况在拉取时
/// 处理（[`TsPlugins::refresh_availability`]）。没有缓存时全部不可用。
pub fn cached_unavailable(dir: &Path, gated: &[&str]) -> HashSet<String> {
    let features = read_cache(dir)
        .map(|cached| cached.features)
        .unwrap_or_default();
    restrict(gated.iter().copied(), &features)
        .into_iter()
        .filter(|(_, availability)| !availability.available)
        .map(|(name, _)| name)
        .collect()
}

/// 插件进程起来之前的可用性：缓存里的结果（同 [`cached_unavailable`]）。
pub(crate) fn initial(dir: &Path, gated: &[String]) -> Availability {
    let features = read_cache(dir)
        .map(|cached| cached.features)
        .unwrap_or_default();
    restrict(gated.iter().map(String::as_str), &features)
}

/// 服务端的响应 `{ features: { <包名>: { available, internal_only } } }`；形状不对时报错，按拉取失败沿用上次。
fn parse(value: Value) -> anyhow::Result<Availability> {
    let response: Response = serde_json::from_value(value)?;
    Ok(response
        .features
        .into_iter()
        .map(|(name, served)| {
            let availability = FeatureAvailability {
                available: served.available,
                internal_only: served.internal_only,
            };
            (name, availability)
        })
        .collect())
}

impl TsPlugins {
    /// 受管控的行（包名）与宿主登记的能力键：拉到的结果只留这些，缺的按不可用（[`restrict`]）。
    fn gated(&self) -> Vec<String> {
        self.plugins()
            .into_iter()
            .filter(|plugin| plugin.gated && !plugin.always_on)
            .map(|plugin| plugin.name)
            .chain(self.capability_keys.iter().flat_map(|keys| keys.names()))
            .collect()
    }

    /// 要求登录 FtAi 账号的受管控行（包名）：未登录时强制按不可用整行撤下。
    fn requires_account(&self) -> HashSet<String> {
        self.plugins()
            .into_iter()
            .filter(|plugin| plugin.gated && !plugin.always_on && plugin.requires_account)
            .map(|plugin| plugin.name)
            .collect()
    }

    /// 远程停用着的行。
    pub(crate) fn remotely_unavailable(&self) -> HashSet<String> {
        self.availability
            .borrow()
            .iter()
            .filter(|(_, availability)| !availability.available)
            .map(|(name, _)| name.clone())
            .collect()
    }

    /// 换上新的可用性：先盖上强制开关，变了就让各行照它与用户的开关生效（[`TsPlugins::reconcile`]），`disabled.json` 不动；
    /// 能力键的值同时写进宿主层那一份，核心插件随之切换。与装卸、开关互斥。
    async fn set_availability(&self, mut next: Availability) {
        let Some(packages) = &self.packages else {
            return;
        };
        if let Some(keys) = &self.capability_keys {
            keys.overlay(&mut next);
        }
        let _busy = packages.busy.lock().await;
        let mut changed = false;
        self.availability.send_if_modified(|current| {
            changed = *current != next;
            *current = next.clone();
            changed
        });
        if let Some(keys) = &self.capability_keys {
            keys.publish(&next);
        }
        if changed {
            self.reconcile(packages).await;
        }
    }

    /// 拉一次可用性并生效。主体与缓存的不同时先按不可用；拉取失败沿用上次；拉取期间又换了主体时结果作废（换人的通知会再拉）。
    async fn refresh_availability(&self, account: &FtaiAccount) {
        let Some(packages) = &self.packages else {
            return;
        };
        let dir = packages.dir();
        let gated = self.gated();
        let subject = account.current_subject();
        if read_cache(dir).is_none_or(|cached| cached.subject != subject) {
            self.set_availability(restrict(
                gated.iter().map(String::as_str),
                &Availability::new(),
            ))
            .await;
        }
        let fetched = match account.desktop_features().await {
            // 服务端明确不给这个账号：不沿用上次的
            Err(error) if !may_use_last_known(&error) => Ok(Availability::new()),
            fetched => fetched
                .map_err(|error| anyhow::anyhow!("{}: {}", error.code, error.message))
                .and_then(parse),
        };
        let mut features = match fetched {
            Ok(features) => restrict(gated.iter().map(String::as_str), &features),
            Err(error) => {
                // 未登录（BYOK/离线）场景下拉取失败属预期静默降级，避免周期性刷屏 warn 日志。
                if subject.is_none() {
                    tracing::debug!(
                        "feature availability was not fetched while signed out, keeping the last result: {error:#}"
                    );
                } else {
                    tracing::warn!(
                        "feature availability was not fetched, keeping the last result: {error:#}"
                    );
                }
                return;
            }
        };
        // 要求登录态的受管控行在未登录时一律按不可用处理，避免公共开关把需要账号才能用的入口暴露给免登录用户。
        if subject.is_none() {
            for name in self.requires_account() {
                if let Some(item) = features.get_mut(&name) {
                    item.available = false;
                }
            }
        }
        if account.current_subject() != subject {
            return;
        }
        let cached = Cached {
            subject,
            features: features.clone(),
        };
        if let Err(error) = write_cache(dir, &cached) {
            tracing::warn!("saving the feature availability failed: {error:#}");
        }
        self.set_availability(features).await;
    }
}

/// 跟着账号拉取可用性：恢复登录之后拉一次，主体变化时与每 [`REFRESH_INTERVAL`] 再拉。作用域（账号服务）撤销时停下。
pub(crate) fn follow(ctx: &Context, service: Arc<TsPlugins>, account: Arc<FtaiAccount>) {
    let changed = Arc::new(tokio::sync::Notify::new());
    let notifying = changed.clone();
    ctx.on::<SubjectChanged, _, _>(move |()| {
        // 拉取期间到达的变化留下一个许可，这一轮结束后马上再拉
        notifying.notify_one();
        async {}
    });
    ctx.spawn(async move {
        account.restored().await;
        loop {
            service.refresh_availability(&account).await;
            tokio::select! {
                () = changed.notified() => {}
                () = tokio::time::sleep(REFRESH_INTERVAL) => {}
            }
        }
    });
}

/// 宿主协议的 `tsPlugins.availability`：受管控行的可用性，先给当前的，之后每次变化给一份。界面据此隐藏不可用的行、显示标记。
pub(crate) fn register_host_methods(
    ctx: &Context,
    remote: &Remote,
    service: &Arc<TsPlugins>,
) -> anyhow::Result<()> {
    let watching = service.clone();
    remote.stream(ctx, "tsPlugins.availability", move |(): ()| {
        let changes = watching.availability.subscribe();
        futures::stream::unfold((changes, true), |(mut changes, first)| async move {
            if !first {
                changes.changed().await.ok()?;
            }
            let availability = changes.borrow_and_update().clone();
            Some((Ok::<_, RemoteError>(availability), (changes, false)))
        })
    })?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::AtomicBool;

    use parking_lot::Mutex;
    use tokio::sync::watch;

    use crate::packages::Packages;
    use crate::worker::Worker;
    use crate::{Role, TsPlugin};

    use super::*;

    fn available(internal_only: bool) -> FeatureAvailability {
        FeatureAvailability {
            available: true,
            internal_only,
        }
    }

    /// 只有清单、开关与可用性的插件宿主：不起插件进程，也没有界面与核心插件。
    fn service(home: &Path, plugins: Vec<TsPlugin>) -> TsPlugins {
        let engine = Arc::new(ftai_agent::engine::Engine::new(
            ftai_framework::App::new().context().clone(),
            home,
            home,
            home.to_owned(),
            ftai_llm::http_client().unwrap(),
            Default::default(),
        ));
        let worker = |role| {
            let registry = engine.registry().clone();
            Arc::new(Worker::new(role, engine.clone(), registry))
        };
        let config = serde_json::from_value(serde_json::json!({
            "dir": home.join("plugins"),
            "registry": "https://registry.npmjs.org/",
            "profileHome": home,
            "appRows": [],
        }))
        .unwrap();
        let pnpm = crate::runtime::pnpm(None);
        let packages = Packages::new(pnpm, &config, plugins.clone(), Vec::new(), &[], &[]).unwrap();
        TsPlugins {
            first: worker(Role::FirstParty),
            third: worker(Role::ThirdParty),
            packages: Some(Arc::new(packages)),
            plugins: Mutex::new(plugins),
            skipped: Mutex::default(),
            client: None,
            leaving: Mutex::default(),
            holding: AtomicBool::new(false),
            core: None,
            availability: watch::Sender::new(Availability::new()),
            capability_keys: None,
            trust: None,
            dev: None,
            list_revision: watch::Sender::new(0),
        }
    }

    #[test]
    fn rows_missing_from_the_result_are_unavailable() {
        let features = Availability::from([
            ("a".to_owned(), available(true)),
            ("other".to_owned(), available(false)),
        ]);
        assert_eq!(
            restrict(["a", "b"], &features),
            Availability::from([
                ("a".to_owned(), available(true)),
                ("b".to_owned(), FeatureAvailability::default()),
            ])
        );
    }

    #[test]
    fn startup_follows_the_cache_and_is_unavailable_without_one() {
        let dir = tempfile::tempdir().unwrap();
        assert_eq!(
            cached_unavailable(dir.path(), &["a", "b"]),
            HashSet::from(["a".to_owned(), "b".to_owned()])
        );
        let cached = Cached {
            subject: Some(("1".to_owned(), Some("0".to_owned()))),
            features: Availability::from([("a".to_owned(), available(false))]),
        };
        write_cache(dir.path(), &cached).unwrap();
        assert_eq!(
            cached_unavailable(dir.path(), &["a", "b"]),
            HashSet::from(["b".to_owned()])
        );
        assert_eq!(
            initial(dir.path(), &["a".to_owned()]),
            Availability::from([("a".to_owned(), available(false))])
        );
    }

    /// 远程开放一行时用户的开关没有变，界面只能靠清单的通知重读；收到时读到的已经是新状态。
    #[tokio::test]
    async fn opening_a_row_remotely_asks_for_the_list_to_be_read_again() {
        let dir = tempfile::tempdir().unwrap();
        let row = TsPlugin {
            name: "a".into(),
            first_party: true,
            gated: true,
            resident: true,
            disabled: true,
            withdrawn: true,
            ..serde_json::from_value(serde_json::json!({ "name": "a" })).unwrap()
        };
        let service = service(dir.path(), vec![row]);
        let mut changes = service.list_changes();
        changes.mark_unchanged();
        let served = Availability::from([("a".to_owned(), available(false))]);
        service.set_availability(served.clone()).await;
        assert!(changes.has_changed().unwrap());
        assert!(!service.plugins()[0].disabled);

        changes.mark_unchanged();
        service.set_availability(served).await;
        assert!(!changes.has_changed().unwrap());
    }

    #[test]
    fn an_unreadable_cache_counts_as_none() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join(AVAILABILITY_FILE), b"{").unwrap();
        assert_eq!(
            cached_unavailable(dir.path(), &["a"]),
            HashSet::from(["a".to_owned()])
        );
    }

    #[test]
    fn the_server_response_is_parsed_and_bad_shapes_are_errors() {
        let parsed = parse(serde_json::json!({
            "features": { "a": { "available": true, "internal_only": true } }
        }))
        .unwrap();
        assert_eq!(
            parsed,
            Availability::from([("a".to_owned(), available(true))])
        );
        assert!(parse(serde_json::json!({ "a": true })).is_err());
        assert!(parse(serde_json::json!({ "features": { "a": { "available": "yes" } } })).is_err());
    }
}
