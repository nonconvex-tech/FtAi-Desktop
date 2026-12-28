//! 桌面端可选活跃统计。只有本机同意后才生成月标识，不使用账号、更新器或远控标识。
//! 界面只能报告两种主动操作；登录状态、日期和发行版均由宿主确定。

use chrono::{DateTime, Datelike, TimeDelta, Utc};
use ftai_remote::{ErrorCategory, RemoteError, UserAction};
use ftai_storage::{Domain, DomainSpec, storages_dir};
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use std::path::Path;
use tokio::sync::watch;

use crate::{FtaiAccount, ftai_api::FtaiApi, node_platform, random_id};

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum ActivityEdition {
    Oss,
    Commercial,
}

#[derive(Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub(super) enum Event {
    AppActive,
    ChatSuccess,
    #[serde(skip_deserializing)]
    LoginSeen,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Record {
    pub event: Event,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Toggle {
    pub enabled: bool,
    #[serde(default, rename = "firstChoice")]
    pub first_choice: bool,
}

/// 严格限定出网字段，不接受业务埋点的可变属性。
#[derive(Serialize)]
pub(crate) struct Payload<'a> {
    anonymous_id: &'a str,
    edition: ActivityEdition,
    version: &'a str,
    platform: &'static str,
    logged_in: bool,
    event: Event,
}

#[derive(Clone, Default, Serialize, Deserialize)]
struct Preference {
    // None 只表示尚未选择。此前版本落盘的布尔值仍是明确选择，升级时绝不重新询问。
    enabled: Option<bool>,
    month: Option<Month>,
}

#[derive(Clone, Serialize, Deserialize)]
struct Month {
    year_month: (i32, u32),
    id: String,
    // 同一目录切换发行包时保留月标识供总计去重，但不能用一个版别的成功记录挡住另一个版别。
    oss: Reported,
    commercial: Reported,
}

#[derive(Clone, Default, Serialize, Deserialize)]
struct Reported {
    login_seen: bool,
    // 每个事件的两格分别为未登录、已登录时上次成功的日号，0 表示本月还没有。
    app_days: [u32; 2],
    chat_days: [u32; 2],
}

impl Preference {
    fn current_month(&mut self, date: chrono::NaiveDate) -> &mut Month {
        let year_month = (date.year(), date.month());
        if self
            .month
            .as_ref()
            .is_none_or(|m| m.year_month != year_month)
        {
            self.month = Some(Month {
                year_month,
                id: random_id(),
                oss: Reported::default(),
                commercial: Reported::default(),
            });
        }
        self.month.as_mut().expect("month initialized")
    }
}

impl Reported {
    /// 只在收到成功响应后持久化这份修改；失败时下次真实操作仍可重试。
    fn mark(&mut self, event: Event, logged_in: bool, day: u32) -> bool {
        let index = usize::from(logged_in);
        let last = match event {
            Event::AppActive => &mut self.app_days[index],
            Event::ChatSuccess => &mut self.chat_days[index],
            Event::LoginSeen => return logged_in && !std::mem::replace(&mut self.login_seen, true),
        };
        std::mem::replace(last, day) != day
    }
}

/// 统计日期与后端统一为 UTC+8，不随旅行或系统时区变化。
fn date_at(now: DateTime<Utc>) -> chrono::NaiveDate {
    (now + TimeDelta::hours(8)).date_naive()
}

pub(super) struct Activity {
    edition: Option<ActivityEdition>,
    // 存储不可用时只停统计，绝不能阻止登录。锁只覆盖本机读改写，不跨网络等待。
    store: Option<Mutex<Domain<Preference>>>,
    sending: tokio::sync::Mutex<()>,
    changed: watch::Sender<()>,
}

fn preferences(home: &Path, packaged: bool) -> anyhow::Result<Domain<Preference>> {
    // 开发、走查环境可验证设置交互，但不能在同一数据目录里代替发行版取得同意。
    let name = if packaged {
        "desktop_activity"
    } else {
        "desktop_activity_dev"
    };
    let spec = DomainSpec {
        name,
        version: 1,
        tables: &[],
    };
    Domain::open(&storages_dir(home), spec, Preference::default())
}

/// 仅供 CLI 在独占宿主目录时离线预设拒绝。与设置页相同，写入拒绝时清除旧标识和去重记录。
pub fn disable_desktop_activity(home: &Path) -> anyhow::Result<()> {
    preferences(home, true)?.set_global(&Preference {
        enabled: Some(false),
        month: None,
    })
}

impl Activity {
    pub fn open(home: &Path, edition: Option<ActivityEdition>) -> Self {
        Self {
            edition,
            store: preferences(home, edition.is_some()).ok().map(Mutex::new),
            sending: tokio::sync::Mutex::new(()),
            changed: watch::Sender::new(()),
        }
    }

    /// 只有可参与的发行包才需要首次询问。缺少或损坏的存储不得隐式授权。
    pub fn enabled(&self) -> Result<Option<bool>, RemoteError> {
        self.store
            .as_ref()
            .and_then(|s| s.lock().global().ok())
            .map(|p| {
                if self.edition.is_some() {
                    p.enabled
                } else {
                    Some(p.enabled.unwrap_or(false))
                }
            })
            .ok_or_else(|| {
                RemoteError::new(
                    "ftai-account/activity-storage",
                    "could not read activity preference",
                )
                .classified(ErrorCategory::Storage, &[UserAction::Retry])
            })
    }

    pub fn set_enabled(&self, enabled: bool, first_choice: bool) -> Result<bool, RemoteError> {
        let failed = || {
            RemoteError::new(
                "ftai-account/activity-storage",
                "could not save activity preference",
            )
            .classified(ErrorCategory::Storage, &[UserAction::Retry])
        };
        let store = self.store.as_ref().ok_or_else(failed)?.lock();
        let previous = store.global().map_err(|_| failed())?.enabled;
        // 多个窗口同时询问时只接受第一次决定。迟到的同意不能推翻设置页或其他窗口的拒绝。
        if first_choice && let Some(choice) = previous {
            return Ok(choice);
        }
        if previous != Some(enabled) {
            // 写盘失败不假装设置成功；撤回时同一笔原子写入清除标识与去重记录。
            store
                .set_global(&Preference {
                    enabled: Some(enabled),
                    month: None,
                })
                .map_err(|_| failed())?;
            self.changed.send_replace(());
        }
        Ok(enabled)
    }

    async fn record(&self, api: &FtaiApi, version: &str, event: Event, logged_in: bool) -> bool {
        self.record_if_current(api, version, event, logged_in, self.changed.subscribe())
            .await
    }

    async fn record_if_current(
        &self,
        api: &FtaiApi,
        version: &str,
        event: Event,
        logged_in: bool,
        mut changes: watch::Receiver<()>,
    ) -> bool {
        let (Some(edition), Some(storage)) = (self.edition, &self.store) else {
            return false;
        };
        // 同一安装跨窗口及并发事件串行去重。排队和在途请求遇到撤回均取消；旧回包不得恢复已清除的标识。
        let _serial = self.sending.lock().await;
        let date = date_at(Utc::now());
        let mut pref = {
            let store = storage.lock();
            let Ok(mut pref) = store.global() else {
                return false;
            };
            if pref.enabled != Some(true) || changes.has_changed().unwrap_or(true) {
                return false;
            }
            let previous = pref.month.as_ref().map(|m| m.year_month);
            if Some(pref.current_month(date).year_month) != previous
                && store.set_global(&pref).is_err()
            {
                return false;
            }
            pref
        };
        let month = pref.current_month(date);
        let sent_for_edition = match edition {
            ActivityEdition::Oss => &mut month.oss,
            ActivityEdition::Commercial => &mut month.commercial,
        };
        if !sent_for_edition.mark(event, logged_in, date.day()) {
            return true;
        }
        let payload = Payload {
            anonymous_id: &month.id,
            edition,
            version,
            platform: node_platform(),
            logged_in,
            event,
        };
        let sent = tokio::select! {
            biased;
            _ = changes.changed() => false,
            sent = api.report_activity(&payload) => sent,
        };
        if !sent {
            return false;
        }
        let store = storage.lock();
        !changes.has_changed().unwrap_or(true) && store.set_global(&pref).is_ok()
    }
}

impl FtaiAccount {
    /// 登录、启动恢复和已经登录时主动开启均走这里。与普通埋点分离，不传账号信息。
    pub(super) fn observe_login(&self) {
        let changes = self.activity.changed.subscribe();
        if self.activity.edition.is_none()
            || !matches!(self.activity.enabled(), Ok(Some(true)))
            || self.state.lock().session.is_none()
        {
            return;
        }
        let account = self.this();
        self.ctx.spawn(async move {
            if let Some(version) = &account.app_version {
                account
                    .activity
                    .record_if_current(&account.ftai_api, version, Event::LoginSeen, true, changes)
                    .await;
            }
        });
    }

    pub(super) async fn record_activity(&self, event: Event) -> bool {
        let Some(version) = &self.app_version else {
            return false;
        };
        self.restored().await;
        let logged_in = {
            let state = self.state.lock();
            // 保存的登录暂时校验失败不等于主动免登录。
            if state.unverified.is_some() {
                return false;
            }
            state.session.is_some()
        };
        // 常驻客户端跨月时无需定时心跳，首次实际操作即可重新观察登录态。
        if logged_in {
            self.observe_login();
        }
        self.activity
            .record(&self.ftai_api, version, event, logged_in)
            .await
    }
}

#[cfg(test)]
#[path = "../tests/common/mod.rs"]
mod common;

#[cfg(test)]
mod tests {
    use super::common::{Reply, Server};
    use super::*;
    use crate::http::Clients;
    use serde_json::{Value, json};

    #[test]
    fn daily_keys_reset_by_login_state_and_monthly_ids_rotate_at_utc_plus_eight() {
        let date = |s: &str| date_at(s.parse().unwrap());
        let mut pref = Preference::default();
        let day = date("2026-12-30T16:00:00Z");
        let month = pref.current_month(day);
        let id = month.id.clone();
        assert!(month.oss.mark(Event::ChatSuccess, false, day.day()));
        assert!(!month.oss.mark(Event::ChatSuccess, false, day.day()));
        assert!(month.oss.mark(Event::ChatSuccess, true, day.day()));
        assert!(month.oss.mark(Event::AppActive, false, day.day()));
        assert!(month.oss.mark(Event::LoginSeen, true, day.day()));
        let last = pref.current_month(date("2026-12-31T15:59:59Z"));
        assert_eq!(last.id, id);
        assert!(!last.oss.mark(Event::LoginSeen, true, 31));
        let next = pref.current_month(date("2026-12-31T16:00:00Z"));
        assert_ne!(next.id, id);
        assert!(next.oss.mark(Event::LoginSeen, true, 1));
        assert!(next.oss.mark(Event::ChatSuccess, false, 1));
        assert!(next.oss.mark(Event::ChatSuccess, false, 2));
    }

    #[test]
    fn renderer_cannot_supply_metadata_or_login_events() {
        for invalid in [
            json!({"event":"login_seen"}),
            json!({"event":"chat_success","logged_in":true}),
            json!({"event":"app_active","text":"input"}),
        ] {
            assert!(serde_json::from_value::<Record>(invalid).is_err());
        }
        assert!(serde_json::from_value::<Record>(json!({"event":"chat_success"})).is_ok());
    }

    #[test]
    fn refusal_is_not_an_unanswered_prompt_and_old_dialogs_cannot_override_it() {
        let home = tempfile::tempdir().unwrap();
        let open = || Activity::open(home.path(), Some(ActivityEdition::Oss));
        assert_eq!(open().enabled().unwrap(), None);
        assert!(!open().set_enabled(false, true).unwrap());
        let restarted = open();
        assert_eq!(restarted.enabled().unwrap(), Some(false));
        assert!(!restarted.set_enabled(true, true).unwrap());
        assert!(restarted.set_enabled(true, false).unwrap());
        assert_eq!(open().enabled().unwrap(), Some(true));
        // 旧版的明确选择是布尔值，不需要迁移或重新弹窗。
        for choice in [true, false] {
            let old: Preference =
                serde_json::from_value(json!({"enabled":choice,"month":null})).unwrap();
            assert_eq!(old.enabled, Some(choice));
        }
    }

    #[test]
    fn cli_opt_out_skips_the_prompt_and_forgets_the_monthly_id() {
        let home = tempfile::tempdir().unwrap();
        disable_desktop_activity(home.path()).unwrap();
        let open = || Activity::open(home.path(), Some(ActivityEdition::Oss));
        assert_eq!(open().enabled().unwrap(), Some(false));
        // 桌面端仍可在设置中主动开启；CLI 再次禁用时需清理已有标识。
        let mut pref = Preference {
            enabled: Some(true),
            month: None,
        };
        pref.current_month(date_at(Utc::now()));
        preferences(home.path(), true)
            .unwrap()
            .set_global(&pref)
            .unwrap();
        disable_desktop_activity(home.path()).unwrap();
        disable_desktop_activity(home.path()).unwrap();
        let choice = preferences(home.path(), true).unwrap().global().unwrap();
        assert_eq!(choice.enabled, Some(false));
        assert!(choice.month.is_none());
        assert!(!open().set_enabled(true, true).unwrap());
    }

    #[tokio::test]
    async fn consent_and_dedup_survive_restart_but_revocation_erases_the_id() {
        let home = tempfile::tempdir().unwrap();
        let open = || Activity::open(home.path(), Some(ActivityEdition::Oss));
        let server = Server::start(|_| Reply::text(204, "")).await;
        let api = FtaiApi::new(server.url.clone(), Clients::direct());
        let activity = open();
        assert_eq!(activity.enabled().unwrap(), None);
        assert!(
            !activity
                .record(&api, "1.2.3", Event::ChatSuccess, false)
                .await
        );
        let dev = Activity::open(home.path(), None);
        dev.set_enabled(true, false).unwrap();
        assert!(!dev.record(&api, "1.2.3", Event::ChatSuccess, false).await);
        assert_eq!(open().enabled().unwrap(), None);
        assert!(server.taken().is_empty());
        activity.set_enabled(true, false).unwrap();
        let report = || activity.record(&api, "1.2.3", Event::ChatSuccess, true);
        assert_eq!(tokio::join!(report(), report()), (true, true));
        let requests = server.taken();
        assert_eq!(requests.len(), 1);
        let req = &requests[0];
        assert_eq!(req.method, "POST");
        assert_eq!(req.target, "/api/v1/desktop/activity");
        for key in ["cookie", "authorization", "x-token-user-auth"] {
            assert!(!req.headers.contains_key(key));
        }
        let body: Value = serde_json::from_str(&req.body).unwrap();
        let id = body["anonymous_id"].as_str().unwrap();
        assert_eq!(id.len(), 36);
        assert_eq!(
            body,
            json!({"anonymous_id":id,"edition":"oss","version":"1.2.3","platform":node_platform(),"logged_in":true,"event":"chat_success"})
        );
        let restarted = open();
        assert!(
            restarted
                .record(&api, "1.2.4", Event::ChatSuccess, true)
                .await
        );
        assert!(server.taken().is_empty());
        restarted.set_enabled(false, false).unwrap();
        let revoked = open();
        assert!(
            revoked
                .store
                .as_ref()
                .unwrap()
                .lock()
                .global()
                .unwrap()
                .month
                .is_none()
        );
        assert!(!revoked.record(&api, "1.2.4", Event::LoginSeen, true).await);
        revoked.set_enabled(true, false).unwrap();
        assert!(
            revoked
                .record(&api, "1.2.4", Event::ChatSuccess, false)
                .await
        );
        let new: Value = serde_json::from_str(&server.taken()[0].body).unwrap();
        assert_ne!(new["anonymous_id"], id);
        assert_eq!(new["logged_in"], false);
    }

    #[tokio::test]
    async fn delayed_login_cannot_borrow_a_new_consent_and_editions_count_separately() {
        let home = tempfile::tempdir().unwrap();
        let server = Server::start(|_| Reply::text(204, "")).await;
        let api = FtaiApi::new(server.url.clone(), Clients::direct());
        let activity = Activity::open(home.path(), Some(ActivityEdition::Oss));
        activity.set_enabled(true, false).unwrap();
        let old = activity.changed.subscribe();
        activity.set_enabled(false, false).unwrap();
        activity.set_enabled(true, false).unwrap();
        assert!(
            !activity
                .record_if_current(&api, "1.2.3", Event::LoginSeen, true, old)
                .await
        );
        assert!(server.taken().is_empty());
        assert!(activity.record(&api, "1.2.3", Event::LoginSeen, true).await);
        let other = Activity::open(home.path(), Some(ActivityEdition::Commercial));
        assert!(other.record(&api, "1.2.3", Event::LoginSeen, true).await);
        let bodies: Vec<Value> = server
            .taken()
            .iter()
            .map(|r| serde_json::from_str(&r.body).unwrap())
            .collect();
        assert_eq!(bodies.len(), 2);
        assert_eq!(bodies[0]["anonymous_id"], bodies[1]["anonymous_id"]);
        assert_eq!(bodies[0]["event"], "login_seen");
        assert_eq!(bodies[1]["edition"], "commercial");
    }

    #[tokio::test]
    async fn redirects_are_not_followed_and_failed_requests_do_not_consume_the_day() {
        let home = tempfile::tempdir().unwrap();
        let activity = Activity::open(home.path(), Some(ActivityEdition::Commercial));
        activity.set_enabled(true, false).unwrap();
        let server = Server::start(|_| Reply {
            status: 307,
            headers: vec![("Location".into(), "/other".into())],
            body: String::new(),
        })
        .await;
        let api = FtaiApi::new(server.url.clone(), Clients::direct());
        let report = || activity.record(&api, "1.2.3", Event::AppActive, false);
        assert!(!report().await);
        let requests = server.taken();
        assert_eq!(requests.len(), 1);
        server.respond(|_| Reply::text(204, ""));
        assert!(report().await);
        assert_eq!(server.taken()[0].body, requests[0].body);
    }
}
