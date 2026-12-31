//! 模型目录（0.12 会话控制器的 `modelCatalog`）与新会话的默认模型：界面的模型选择器与插件（0.12 的 remote-control 按
//! 手机给的模型名找选择）读同一份。

use ftai_llm::routes::ModelProfile;
use serde::Serialize;
use ts_rs::TS;

use crate::engine::Engine;

/// 新会话的默认模型存在 profile 补丁的这一行（同 0.12），每次发送时写成这次用的模型。
pub(crate) const DEFAULT_MODEL_ROW: (&str, &str) = (
    "agent-default-model",
    "@deepseek-ai/dsh-agent-default-model",
);

/// 模型目录（`ModelCatalogView`）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct ModelCatalog {
    /// 注册了的路由，账号自带的通道在前、各按注册顺序；藏起来的模型与没有模型的路由不列。
    pub providers: Vec<CatalogProvider>,
    /// 新会话的默认模型：存着的原样给出（同 0.12）；没有存过时用路由给的默认模型（FTAI 的两条路由由服务端配置下发），
    /// 都没有时为 None。存着的不在目录里时（切换了登录主体、模型下线）不在这里改：界面对账号托管路由改用
    /// `route_default_selection`，对其余来源留空、请用户重选；命令行与远程控制各自回落到可用的模型。
    pub default_selection: Option<ModelSelection>,
    /// 路由给的默认模型（FTAI 的两条路由由服务端配置下发），不看本机存着的上一次的选择；没有路由给时不下发。
    /// 界面据此把用户从不推荐的模型引到账号配置的默认模型上，也在切换登录主体使原来的账号托管模型失效后改用它；不能用
    /// `default_selection`：那是用户自己上次用的。
    #[ts(optional)]
    #[serde(skip_serializing_if = "Option::is_none")]
    pub route_default_selection: Option<ModelSelection>,
    /// 新会话默认用 Orchestrator 时，是目录里的哪一项（它的模型 id）：上一次选的是那一项、它现在还在目录里。这时
    /// `default_selection` 是它的规划模型，不认识这个模式的读者（插件、远程控制）照普通模型用。
    #[ts(optional)]
    #[serde(skip_serializing_if = "Option::is_none")]
    pub default_orchestrator: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct CatalogProvider {
    pub name: String,
    pub display_name: String,
    // 仅本机桌面目录下发；界面不能把它作为缺少选择时的兜底。
    #[ts(optional)]
    #[serde(skip_serializing_if = "Option::is_none")]
    pub subscription: Option<bool>,
    pub models: Vec<CatalogModel>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct CatalogModel {
    pub id: String,
    pub name: String,
    /// 可选的推理强度（宿主给出的顺序）；模型不支持选择时为空。
    pub reasoning_efforts: Vec<String>,
    #[ts(optional)]
    #[serde(skip_serializing_if = "Option::is_none")]
    pub default_reasoning_effort: Option<String>,
    /// 模型选择器展示的资料；注册方没给时不下发（第三方提供方的模型都没有）。
    #[ts(optional)]
    #[serde(skip_serializing_if = "Option::is_none")]
    pub profile: Option<ModelProfile>,
    /// 只有 Orchestrator 项（[`crate::orchestrator::model_id`]）有：它用的两个模型在这条路由上的 id，界面据此显示这一轮
    /// 实际在跑的是哪个模型。
    #[ts(optional)]
    #[serde(skip_serializing_if = "Option::is_none")]
    pub orchestrator: Option<CatalogOrchestrator>,
}

/// Orchestrator 项用的两个模型（同一条路由上的模型 id）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct CatalogOrchestrator {
    pub planner: String,
    pub executor: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct ModelSelection {
    pub provider_name: String,
    pub model: String,
    #[ts(optional)]
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reasoning_effort: Option<String>,
}

impl Engine {
    /// 此刻的模型目录。默认模型读不出来时记日志，按没有存过处理。
    pub fn model_catalog(&self) -> ModelCatalog {
        self.catalog_for(false)
    }

    pub(crate) fn catalog_for(&self, desktop: bool) -> ModelCatalog {
        let routes = if desktop {
            self.routes.desktop_routes()
        } else {
            self.routes
                .routes()
                .into_iter()
                .map(|route| (route, false))
                .collect()
        };
        let providers = routes
            .into_iter()
            .filter_map(|(route, subscription)| {
                let models: Vec<CatalogModel> = route
                    .models
                    .iter()
                    .filter(|model| !model.hidden)
                    .map(|model| CatalogModel {
                        id: model.id.clone(),
                        name: model.name.clone(),
                        reasoning_efforts: model.reasoning_efforts.clone(),
                        default_reasoning_effort: model.default_reasoning_effort.clone(),
                        profile: self.routes.profile(&route.provider, &model.id),
                        orchestrator: None,
                    })
                    .collect();
                let mut models = models;
                models.extend(self.orchestrator_models(&route));
                (!models.is_empty()).then(|| CatalogProvider {
                    subscription: subscription.then_some(true),
                    name: route.provider,
                    display_name: route.display_name,
                    models,
                })
            })
            .collect();
        let saved = match self.profile.config(DEFAULT_MODEL_ROW.0) {
            Ok(saved) => saved,
            Err(error) => {
                tracing::warn!("could not read the default model: {error:#}");
                None
            }
        };
        let text = |key: &str| {
            saved
                .as_ref()
                .and_then(|saved| saved[key].as_str())
                .map(str::to_owned)
        };
        let route_default_selection = self.routes.default_model().map(|default| ModelSelection {
            provider_name: default.provider,
            model: default.model,
            reasoning_effort: None,
        });
        let default_selection = match text("provider").zip(text("model")) {
            // 选择器须保留原值以便提示已失效的选择；非桌面不能经默认项看到受限路由，即便插件已卸载。
            Some((provider, _))
                if !desktop
                    && (self.routes.is_subscription(&provider)
                        || saved.as_ref().is_some_and(|v| v["subscription"] == true)) =>
            {
                route_default_selection.clone()
            }
            Some((provider_name, model)) => Some(ModelSelection {
                provider_name,
                model,
                reasoning_effort: text("reasoningEffort"),
            }),
            None => route_default_selection.clone(),
        };
        let default_orchestrator = saved
            .as_ref()
            .and_then(|saved| saved["orchestrator"].as_str())
            .zip(default_selection.as_ref())
            .filter(|(entry, selection)| {
                self.orchestrator_pair(&selection.provider_name, entry)
                    .is_some()
            })
            .map(|(entry, _)| crate::orchestrator::model_id(entry));
        ModelCatalog {
            providers,
            default_selection,
            route_default_selection,
            default_orchestrator,
        }
    }

    /// 这条路由的 Orchestrator 项（[`crate::orchestrator::model_id`]）：配了几对能用的模型就有几项，排在模型清单末尾。
    /// 没有可选的推理强度，两个角色的强度随那一对模型定。
    fn orchestrator_models(&self, route: &ftai_ext::ModelRoute) -> Vec<CatalogModel> {
        let name = |role: &crate::orchestrator::RoleModel| {
            route
                .models
                .iter()
                .find(|model| model.id == role.model)
                .map_or_else(|| role.model.clone(), |model| model.name.clone())
        };
        self.orchestrator_pairs(&route.provider)
            .into_iter()
            .map(|(label, pair)| {
                let (planner, executor) = (name(&pair.planner), name(&pair.executor));
                CatalogModel {
                    id: crate::orchestrator::model_id(&pair.id),
                    name: label,
                    reasoning_efforts: Vec::new(),
                    default_reasoning_effort: None,
                    profile: Some(ModelProfile {
                        tags: Vec::new(),
                        description: Some(ftai_llm::routes::ModelDescription {
                            zh_cn: format!(
                                "由 {planner} 规划、{executor} 执行，在同一个对话里自动切换。"
                            ),
                            en_us: format!(
                                "Plans with {planner} and carries the plan out with {executor}, switching within the same conversation."
                            ),
                        }),
                        multimodal: None,
                        context_window: None,
                    }),
                    orchestrator: Some(CatalogOrchestrator {
                        planner: pair.planner.model,
                        executor: pair.executor.model,
                    }),
                }
            })
            .collect()
    }
}
