//! 手机端的模型选择，照 0.12 的 rpc.test.ts。

use ftai_agent::models::{CatalogModel, CatalogProvider, ModelCatalog, ModelSelection};
use ftai_plugin_remote_control::desktop::{
    model_selection_for, model_selection_for_with_alias, remote_models, usable_default,
};
use ftai_plugin_remote_control::rpc::ModelChoice;
use serde_json::json;

fn catalog() -> ModelCatalog {
    let model = |id: &str| CatalogModel {
        id: id.into(),
        name: id.into(),
        reasoning_efforts: Vec::new(),
        default_reasoning_effort: None,
        profile: None,
        orchestrator: None,
    };
    ModelCatalog {
        default_orchestrator: None,
        route_default_selection: None,
        providers: vec![
            CatalogProvider {
                subscription: None,
                name: "managed-alt".into(),
                display_name: "Managed Alt".into(),
                models: vec![
                    model("managed-alt/deepseek/deepseek-v4.1-flash"),
                    model("managed-alt/openai/gpt-6-astra"),
                ],
            },
            CatalogProvider {
                subscription: None,
                name: "ftai".into(),
                display_name: "FtAi".into(),
                models: vec![model("deepseek/deepseek-v4-pro")],
            },
        ],
        default_selection: Some(selection(
            "managed-alt",
            "managed-alt/deepseek/deepseek-v4.1-flash",
        )),
    }
}

fn selection(provider: &str, model: &str) -> ModelSelection {
    ModelSelection {
        provider_name: provider.into(),
        model: model.into(),
        reasoning_effort: None,
    }
}

fn choice(provider: &str, model: Option<&str>) -> ModelChoice {
    ModelChoice {
        model_provider: Some(provider.into()),
        model: model.map(str::to_owned),
        reasoning_effort: None,
    }
}

#[test]
fn the_phone_reasoning_effort_applies_only_when_the_chosen_model_supports_it() {
    let mut catalog = catalog();
    let pro = &mut catalog.providers[1].models[0];
    pro.reasoning_efforts = vec!["low".into(), "medium".into(), "high".into()];
    pro.default_reasoning_effort = Some("medium".into());
    let with_effort = |provider: &str, model: &str, effort: &str| ModelChoice {
        reasoning_effort: Some(effort.into()),
        ..choice(provider, Some(model))
    };
    // 支持的强度带上
    assert_eq!(
        model_selection_for(
            &catalog,
            &with_effort("FTAI", "deepseek/deepseek-v4-pro", "high")
        ),
        Some(ModelSelection {
            reasoning_effort: Some("high".into()),
            ..selection("ftai", "deepseek/deepseek-v4-pro")
        })
    );
    // 不支持的强度、不支持选强度的模型、退回默认模型时：都不带，用模型自己的默认
    assert_eq!(
        model_selection_for(
            &catalog,
            &with_effort("FTAI", "deepseek/deepseek-v4-pro", "max")
        ),
        Some(selection("ftai", "deepseek/deepseek-v4-pro"))
    );
    assert_eq!(
        model_selection_for(
            &catalog,
            &with_effort("managed-alt", "managed-alt/openai/gpt-6-astra", "high")
        ),
        Some(selection("managed-alt", "managed-alt/openai/gpt-6-astra"))
    );
    assert_eq!(
        model_selection_for(&catalog, &with_effort("Mystery", "x", "high")),
        catalog.default_selection
    );
    // 模型列表把可选强度与默认强度给手机；不支持选择的模型不带这两项
    let models = serde_json::to_value(remote_models(&catalog)).unwrap();
    assert_eq!(
        models["providers"][1]["models"][0],
        json!({
            "id": "deepseek/deepseek-v4-pro",
            "name": "deepseek/deepseek-v4-pro",
            "reasoningEfforts": ["low", "medium", "high"],
            "defaultReasoningEffort": "medium",
        })
    );
    assert_eq!(
        models["providers"][0]["models"][0],
        json!({ "id": "managed-alt/deepseek/deepseek-v4.1-flash", "name": "managed-alt/deepseek/deepseek-v4.1-flash" })
    );
}

#[test]
fn phone_provider_names_map_to_routes_and_prefixed_ids_match_with_or_without_the_prefix() {
    let catalog = catalog();
    let alias = |name: &str| (name == "Managed Alt").then_some("managed-alt");
    assert_eq!(
        model_selection_for_with_alias(
            &catalog,
            &choice("FTAI", Some("deepseek/deepseek-v4-pro")),
            alias
        ),
        Some(selection("ftai", "deepseek/deepseek-v4-pro"))
    );
    assert_eq!(
        model_selection_for_with_alias(
            &catalog,
            &choice("Managed Alt", Some("managed-alt/openai/gpt-6-astra")),
            alias
        ),
        Some(selection("managed-alt", "managed-alt/openai/gpt-6-astra"))
    );
    assert_eq!(
        model_selection_for_with_alias(
            &catalog,
            &choice("Managed Alt", Some("openai/gpt-6-astra")),
            alias
        ),
        Some(selection("managed-alt", "managed-alt/openai/gpt-6-astra"))
    );
    assert_eq!(
        model_selection_for(&catalog, &choice("FTAI", None)),
        Some(selection("ftai", "deepseek/deepseek-v4-pro"))
    );
}

#[test]
fn providers_or_models_this_desktop_does_not_have_fall_back_to_the_desktop_default() {
    let catalog = catalog();
    let alias = |name: &str| (name == "Managed Alt").then_some("managed-alt");
    let only_alt = ModelCatalog {
        default_orchestrator: None,
        providers: vec![catalog.providers[0].clone()],
        ..catalog.clone()
    };
    assert_eq!(
        model_selection_for(&only_alt, &choice("FTAI", Some("deepseek/deepseek-v4-pro"))),
        catalog.default_selection
    );
    assert_eq!(
        model_selection_for_with_alias(
            &catalog,
            &choice("Managed Alt", Some("managed-alt/openai/gpt-5.6-sol")),
            alias
        ),
        catalog.default_selection
    );
    assert_eq!(
        model_selection_for(&catalog, &choice("Mystery", Some("x"))),
        catalog.default_selection
    );
}

#[test]
fn route_names_from_the_model_list_are_used_as_is() {
    let catalog = catalog();
    assert_eq!(
        model_selection_for(&catalog, &choice("ftai", Some("deepseek/deepseek-v4-pro"))),
        Some(selection("ftai", "deepseek/deepseek-v4-pro"))
    );
    assert_eq!(
        model_selection_for(
            &catalog,
            &choice("managed-alt", Some("managed-alt/openai/gpt-6-astra"))
        ),
        Some(selection("managed-alt", "managed-alt/openai/gpt-6-astra"))
    );
}

#[test]
fn a_default_this_desktop_does_not_have_falls_back_to_the_first_listed_model() {
    // 存着的默认模型在当前不可用的路由上时回落到目录里第一个模型
    let only_alt = ModelCatalog {
        default_orchestrator: None,
        default_selection: Some(selection("ftai", "deepseek/deepseek-v4-flash")),
        route_default_selection: None,
        providers: vec![catalog().providers[0].clone()],
    };
    let first = selection("managed-alt", "managed-alt/deepseek/deepseek-v4.1-flash");
    assert_eq!(usable_default(&only_alt), Some(first.clone()));
    assert_eq!(
        model_selection_for(&only_alt, &choice("FTAI", Some("deepseek/deepseek-v4-pro"))),
        Some(first.clone())
    );
    assert_eq!(
        model_selection_for(&only_alt, &choice("FTAI", None)),
        Some(first.clone())
    );
    let models = remote_models(&only_alt);
    assert_eq!(models.providers.len(), 1);
    assert_eq!(
        models
            .default
            .map(|default| (default.provider, default.model)),
        Some((first.provider_name, first.model))
    );
    // 目录为空：没有可用的模型，手机端也没有默认项
    let empty = ModelCatalog {
        default_orchestrator: None,
        providers: Vec::new(),
        ..only_alt
    };
    assert_eq!(usable_default(&empty), None);
    assert_eq!(model_selection_for(&empty, &choice("FTAI", None)), None);
    assert_eq!(remote_models(&empty).default, None);
}

#[test]
fn remote_defaults_and_explicit_choices_exclude_desktop_subscriptions() {
    let mut view = catalog();
    view.providers[0].subscription = Some(true);
    assert_eq!(usable_default(&view).unwrap().provider_name, "ftai");
    assert!(model_selection_for(&view, &choice("managed-alt", None)).is_none());
    assert!(
        remote_models(&view)
            .providers
            .iter()
            .all(|item| item.name != "managed-alt")
    );
    view.providers.truncate(1);
    assert!(usable_default(&view).is_none());
    assert!(remote_models(&view).providers.is_empty());
}
