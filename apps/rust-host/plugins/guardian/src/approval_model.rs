//! 审查用哪个模型（照 0.12 的 approval-model.ts）：由服务端配置中心的 `desktop:guardian:approval-model` 下发，按触发审查的
//! 那一步所用的模型路由分两类（按路由分，不看登录身份）：
//! - 账号托管路由（`ftai` 对应 `external_model_id`，其余可选扩展路由由账号扩展映射字段名）→ 经该路由调用服务端指定的审批模型；
//! - 其他路由（用户添加的第三方提供方）→ 不读服务端配置，用会话当前的模型。
//!
//! 托管路由没有配置时 fail-closed，不回退到当前模型：审批结论必须来自被指定的模型。配置缓存 5 分钟；拉取失败时沿用
//! 上一次拉到的值，避免服务端抖动让进行中的会话审查失败。

use std::collections::HashMap;
use std::sync::Arc;

use ftai_ext::ModelRef;
use ftai_plugin_ftai_account::models::FTAI_ROUTE;
use futures::future::BoxFuture;
use serde_json::Value;

/// 配置中心里的键，与服务端约定的键一致。
pub const APPROVAL_MODEL_CONFIG_KEY: &str = "desktop:guardian:approval-model";

const CACHE_TTL_MS: u64 = 5 * 60_000;

/// 配置值：字段名 → 模型 id（空串表示该通道未配置）。
type ApprovalModelConfig = HashMap<String, String>;

fn normalize(raw: Option<&Value>) -> Option<ApprovalModelConfig> {
    let record = raw?.as_object()?;
    let mut map = HashMap::with_capacity(record.len());
    for (key, value) in record {
        let model = value
            .as_str()
            .map_or_else(String::new, |value| value.trim().to_owned());
        map.insert(key.clone(), model);
    }
    Some(map)
}

/// 取配置中心的原始值，不存在时为 None（账号插件的 `system_config`）。
pub type FetchConfig =
    Arc<dyn Fn() -> BoxFuture<'static, anyhow::Result<Option<Value>>> + Send + Sync>;

/// 将模型路由名映射到审批配置字段名；返回 `None` 表示非托管路由，沿用会话当前模型。
pub type ResolveField = Arc<dyn Fn(&str) -> Option<&'static str> + Send + Sync>;

fn default_resolve_field(route: &str) -> Option<&'static str> {
    (route == FTAI_ROUTE).then_some("external_model_id")
}

/// 上一次拉到的配置（服务端没有这项时为 None）与拉取时间。
struct Cached {
    value: Option<ApprovalModelConfig>,
    at: u64,
}

pub struct ApprovalModels {
    fetch: FetchConfig,
    resolve_field: ResolveField,
    /// 毫秒时钟，测试里替换。
    now: Box<dyn Fn() -> u64 + Send + Sync>,
    /// 同时到来的审查排在锁上，共用一次拉取。
    cached: tokio::sync::Mutex<Option<Cached>>,
}

impl ApprovalModels {
    pub fn new(fetch: FetchConfig) -> ApprovalModels {
        ApprovalModels::with_resolver(fetch, Arc::new(default_resolve_field))
    }

    pub fn with_resolver(fetch: FetchConfig, resolve_field: ResolveField) -> ApprovalModels {
        ApprovalModels::with_clock_and_resolver(
            fetch,
            resolve_field,
            Box::new(|| {
                std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .map_or(0, |since| since.as_millis() as u64)
            }),
        )
    }

    pub fn with_clock(
        fetch: FetchConfig,
        now: Box<dyn Fn() -> u64 + Send + Sync>,
    ) -> ApprovalModels {
        ApprovalModels::with_clock_and_resolver(fetch, Arc::new(default_resolve_field), now)
    }

    pub fn with_clock_and_resolver(
        fetch: FetchConfig,
        resolve_field: ResolveField,
        now: Box<dyn Fn() -> u64 + Send + Sync>,
    ) -> ApprovalModels {
        ApprovalModels {
            fetch,
            resolve_field,
            now,
            cached: tokio::sync::Mutex::new(None),
        }
    }

    /// 选出审查模型。托管路由在服务端没有配置时为 None；第一次拉取配置就失败（没有可沿用的值）时把原错误交给调用方，
    /// 由它按审查失败处理。
    pub async fn resolve(&self, current: &ModelRef) -> anyhow::Result<Option<ModelRef>> {
        let Some(field) = (self.resolve_field)(current.provider.as_str()) else {
            return Ok(Some(current.clone()));
        };
        let config = self.load().await?;
        let model = config
            .as_ref()
            .and_then(|map| map.get(field))
            .map(String::as_str)
            .unwrap_or("");
        Ok((!model.is_empty()).then(|| ModelRef {
            provider: current.provider.clone(),
            model: model.to_owned(),
        }))
    }

    /// 缓存有效时直接用；否则拉取。拉取失败时沿用上次的值（不算刷新成功，下一次再拉）。
    async fn load(&self) -> anyhow::Result<Option<ApprovalModelConfig>> {
        let mut cached = self.cached.lock().await;
        let now = (self.now)();
        if let Some(cached) = cached.as_ref()
            && now.saturating_sub(cached.at) < CACHE_TTL_MS
        {
            return Ok(cached.value.clone());
        }
        match (self.fetch)().await {
            Ok(raw) => {
                let value = normalize(raw.as_ref());
                *cached = Some(Cached {
                    value: value.clone(),
                    at: now,
                });
                Ok(value)
            }
            Err(error) => match cached.as_ref() {
                Some(previous) => {
                    tracing::warn!(
                        "guardian: could not refresh the approval model config, keeping the last one: {error:#}"
                    );
                    Ok(previous.value.clone())
                }
                None => Err(error),
            },
        }
    }
}

#[cfg(test)]
mod tests {
    use std::sync::Mutex;
    use std::sync::atomic::{AtomicU64, Ordering};

    use super::*;
    use futures::FutureExt;
    use serde_json::json;

    // 用例移植自 0.12 的 approval-model.test.ts

    fn config() -> Value {
        json!({
            "alt_model_id": "managed-alt/xiaomi/mimo-v2.6-flash",
            "external_model_id": "deepseek/deepseek-v4-flash",
        })
    }

    fn custom_resolver() -> ResolveField {
        Arc::new(|route| match route {
            FTAI_ROUTE => Some("external_model_id"),
            "managed-alt" => Some("alt_model_id"),
            _ => None,
        })
    }

    fn model(provider: &str, model: &str) -> ModelRef {
        ModelRef {
            provider: provider.into(),
            model: model.into(),
        }
    }

    /// 依次给出结果的配置来源（用完后重复最后一个），记下调用次数。
    fn scripted(
        results: Vec<Result<Option<Value>, &'static str>>,
    ) -> (FetchConfig, Arc<AtomicU64>) {
        let calls = Arc::new(AtomicU64::new(0));
        let results = Arc::new(Mutex::new(results));
        let counted = calls.clone();
        let fetch: FetchConfig = Arc::new(move || {
            let index = counted.fetch_add(1, Ordering::SeqCst) as usize;
            let results = results.lock().unwrap();
            let result = results[index.min(results.len() - 1)].clone();
            async move { result.map_err(anyhow::Error::msg) }.boxed()
        });
        (fetch, calls)
    }

    #[tokio::test]
    async fn routes_pick_their_models() {
        let (fetch, calls) = scripted(vec![Ok(Some(config()))]);
        let models = ApprovalModels::with_resolver(fetch, custom_resolver());
        assert_eq!(
            models.resolve(&model("ftai", "qwen/qwen3")).await.unwrap(),
            Some(model("ftai", "deepseek/deepseek-v4-flash"))
        );
        assert_eq!(
            models
                .resolve(&model("managed-alt", "openai/gpt"))
                .await
                .unwrap(),
            Some(model("managed-alt", "managed-alt/xiaomi/mimo-v2.6-flash"))
        );
        assert_eq!(
            models
                .resolve(&model("openrouter", "some/model"))
                .await
                .unwrap(),
            Some(model("openrouter", "some/model"))
        );
        assert_eq!(calls.load(Ordering::SeqCst), 1);
    }

    #[tokio::test]
    async fn missing_config_means_not_configured() {
        let (fetch, _) = scripted(vec![Ok(None)]);
        assert_eq!(
            ApprovalModels::new(fetch)
                .resolve(&model("ftai", "m"))
                .await
                .unwrap(),
            None
        );
        let (fetch, _) = scripted(vec![Ok(Some(json!({
            "alt_model_id": " ",
            "external_model_id": "deepseek/deepseek-v4-flash",
        })))]);
        let partial = ApprovalModels::with_resolver(fetch, custom_resolver());
        assert_eq!(
            partial.resolve(&model("managed-alt", "m")).await.unwrap(),
            None
        );
        assert_eq!(
            partial.resolve(&model("ftai", "m")).await.unwrap(),
            Some(model("ftai", "deepseek/deepseek-v4-flash"))
        );
    }

    #[tokio::test]
    async fn caches_five_minutes_and_keeps_the_last_value_on_failure() {
        let mut newer = config();
        newer["external_model_id"] = "deepseek/deepseek-v5".into();
        let (fetch, calls) = scripted(vec![
            Err("unreachable"),
            Ok(Some(config())),
            Err("unreachable"),
            Ok(Some(newer)),
        ]);
        let now = Arc::new(AtomicU64::new(0));
        let clock = now.clone();
        let models =
            ApprovalModels::with_clock(fetch, Box::new(move || clock.load(Ordering::SeqCst)));
        let ftai = model("ftai", "m");
        let resolved = |result: anyhow::Result<Option<ModelRef>>| result.unwrap().unwrap().model;

        assert!(
            models
                .resolve(&ftai)
                .await
                .unwrap_err()
                .to_string()
                .contains("unreachable")
        );
        assert_eq!(
            resolved(models.resolve(&ftai).await),
            "deepseek/deepseek-v4-flash"
        );
        now.fetch_add(CACHE_TTL_MS - 1, Ordering::SeqCst);
        assert_eq!(
            resolved(models.resolve(&ftai).await),
            "deepseek/deepseek-v4-flash"
        );
        assert_eq!(calls.load(Ordering::SeqCst), 2);

        now.fetch_add(1, Ordering::SeqCst);
        assert_eq!(
            resolved(models.resolve(&ftai).await),
            "deepseek/deepseek-v4-flash"
        );
        // 沿用旧值不算刷新成功，下一次审查再取
        assert_eq!(
            resolved(models.resolve(&ftai).await),
            "deepseek/deepseek-v5"
        );
        assert_eq!(calls.load(Ordering::SeqCst), 4);
    }

    #[tokio::test]
    async fn concurrent_reviews_share_one_fetch() {
        let (fetch, calls) = scripted(vec![Ok(Some(config()))]);
        let models = ApprovalModels::with_resolver(fetch, custom_resolver());
        let (ftai, alt) = (model("ftai", "m"), model("managed-alt", "m"));
        let (ftai, alt) = tokio::join!(models.resolve(&ftai), models.resolve(&alt));
        assert_eq!(
            ftai.unwrap(),
            Some(model("ftai", "deepseek/deepseek-v4-flash"))
        );
        assert_eq!(
            alt.unwrap(),
            Some(model("managed-alt", "managed-alt/xiaomi/mimo-v2.6-flash"))
        );
        assert_eq!(calls.load(Ordering::SeqCst), 1);
    }
}
