//! `ftai models` 与 `ftai run` 的模型自动解析：复用宿主已有的 `models.catalog` 与 `models.watch`，
//! 让用户可以直接列出可用模型，并在 `ftai run` 中省略 `--provider` / `--model`（自动使用默认模型）。

use std::process::ExitCode;
use std::time::Duration;

use serde_json::Value;

use crate::cli::closest_match;
use crate::flow;
use crate::help::display_width;
use crate::host::{CallError, Client};
use crate::messages::{Lang, Text};

/// 宿主刚启动时模型清单可能还在拉取，短暂等待推送的上限。
const CATALOG_WAIT: Duration = Duration::from_secs(3);

/// 解析后的模型目录视图（仅保留 CLI 展示与匹配所需字段）。
#[derive(Debug, Clone, Default)]
pub struct Catalog {
    pub providers: Vec<Provider>,
    pub default_selection: Option<Selection>,
    pub route_default_selection: Option<Selection>,
}

#[derive(Debug, Clone)]
pub struct Provider {
    pub name: String,
    pub display_name: String,
    pub models: Vec<Model>,
}

#[derive(Debug, Clone)]
pub struct Model {
    pub id: String,
    pub name: String,
    pub reasoning_efforts: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Selection {
    pub provider: String,
    pub model: String,
}

impl Catalog {
    pub fn from_value(value: &Value) -> Catalog {
        let providers = value["providers"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|p| {
                let name = p["name"].as_str()?.to_owned();
                let display_name = p["displayName"]
                    .as_str()
                    .filter(|s| !s.is_empty())
                    .unwrap_or(&name)
                    .to_owned();
                let models = p["models"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter_map(|m| {
                        let id = m["id"].as_str()?.to_owned();
                        let label = m["name"]
                            .as_str()
                            .filter(|s| !s.is_empty())
                            .unwrap_or(&id)
                            .to_owned();
                        let reasoning_efforts = m["reasoningEfforts"]
                            .as_array()
                            .into_iter()
                            .flatten()
                            .filter_map(Value::as_str)
                            .map(str::to_owned)
                            .collect();
                        Some(Model {
                            id,
                            name: label,
                            reasoning_efforts,
                        })
                    })
                    .collect::<Vec<_>>();
                (!models.is_empty()).then_some(Provider {
                    name,
                    display_name,
                    models,
                })
            })
            .collect();

        let parse_sel = |v: &Value| -> Option<Selection> {
            let provider = v["providerName"].as_str()?.to_owned();
            let model = v["model"].as_str()?.to_owned();
            if provider.is_empty() || model.is_empty() {
                return None;
            }
            Some(Selection { provider, model })
        };

        Catalog {
            providers,
            default_selection: parse_sel(&value["defaultSelection"]),
            route_default_selection: parse_sel(&value["routeDefaultSelection"]),
        }
    }

    pub fn total_models(&self) -> usize {
        self.providers.iter().map(|p| p.models.len()).sum()
    }

    pub fn contains(&self, provider: &str, model: &str) -> bool {
        self.providers
            .iter()
            .any(|p| p.name == provider && p.models.iter().any(|m| m.id == model))
    }

    /// 选出当前生效的默认模型：优先已保存的默认选择，其次路由默认，最后回落到第一个可用模型。
    pub fn effective_default(&self) -> Option<Selection> {
        for cand in [&self.default_selection, &self.route_default_selection] {
            if let Some(sel) = cand
                && self.contains(&sel.provider, &sel.model)
            {
                return Some(sel.clone());
            }
        }
        let first_provider = self.providers.first()?;
        let first_model = first_provider.models.first()?;
        Some(Selection {
            provider: first_provider.name.clone(),
            model: first_model.id.clone(),
        })
    }

    /// 按用户给定的可选 `provider` / `model` 决定最终 `(provider, model)`。
    pub fn resolve(
        &self,
        provider: Option<&str>,
        model: Option<&str>,
        text: Text,
    ) -> Result<Selection, String> {
        let s = text.style();
        let lang = text.lang();
        match (provider, model) {
            (Some(p), Some(m)) => Ok(Selection {
                provider: p.to_owned(),
                model: m.to_owned(),
            }),
            (None, None) => self.effective_default().ok_or_else(|| match lang {
                Lang::Zh => format!(
                    "当前没有可用模型。请先运行 {} 登录，或用 {} 查看原因",
                    s.accent("ftai login"),
                    s.accent("ftai doctor")
                ),
                Lang::En => format!(
                    "No models are available. Sign in with {} or run {} to diagnose",
                    s.accent("ftai login"),
                    s.accent("ftai doctor")
                ),
            }),
            (None, Some(m)) => {
                // 1. 先按精确模型 ID 在全部来源中查找
                let exact: Vec<&Provider> = self
                    .providers
                    .iter()
                    .filter(|p| p.models.iter().any(|item| item.id == m))
                    .collect();
                if exact.len() == 1 {
                    return Ok(Selection {
                        provider: exact[0].name.clone(),
                        model: m.to_owned(),
                    });
                }
                if exact.len() > 1 {
                    let names: Vec<&str> = exact.iter().map(|p| p.name.as_str()).collect();
                    return Err(match lang {
                        Lang::Zh => format!(
                            "多个模型来源都包含 {}（{}），请用 {} 指定来源",
                            s.bold(m),
                            names.join("、"),
                            s.accent(&format!("ftai run -p {} -m {m}", names[0]))
                        ),
                        Lang::En => format!(
                            "Model {} exists in multiple providers ({}). Specify one with {}",
                            s.bold(m),
                            names.join(", "),
                            s.accent(&format!("ftai run -p {} -m {m}", names[0]))
                        ),
                    });
                }
                // 2. 支持 `<来源>/<模型>` 快捷写法
                if let Some((p, id)) = m.split_once('/')
                    && self.contains(p, id)
                {
                    return Ok(Selection {
                        provider: p.to_owned(),
                        model: id.to_owned(),
                    });
                }
                // 3. 找不到时给出拼写建议与 `ftai models` 引导
                let all_ids = self
                    .providers
                    .iter()
                    .flat_map(|p| p.models.iter().map(|item| item.id.as_str()));
                let hint = match closest_match(m, all_ids) {
                    Some(sug) => match lang {
                        Lang::Zh => format!(
                            "找不到模型 {}。你是不是想用 {}？运行 {} 查看全部可用模型",
                            s.bold(m),
                            s.accent(&sug),
                            s.accent("ftai models")
                        ),
                        Lang::En => format!(
                            "Model {} not found. Did you mean {}? Run {} to list available models",
                            s.bold(m),
                            s.accent(&sug),
                            s.accent("ftai models")
                        ),
                    },
                    None => match lang {
                        Lang::Zh => format!(
                            "找不到模型 {}。运行 {} 查看全部可用模型",
                            s.bold(m),
                            s.accent("ftai models")
                        ),
                        Lang::En => format!(
                            "Model {} not found. Run {} to list available models",
                            s.bold(m),
                            s.accent("ftai models")
                        ),
                    },
                };
                Err(hint)
            }
            (Some(p), None) => {
                let Some(found) = self.providers.iter().find(|item| item.name == p) else {
                    let available: Vec<&str> = self
                        .providers
                        .iter()
                        .map(|item| item.name.as_str())
                        .collect();
                    return Err(if available.is_empty() {
                        match lang {
                            Lang::Zh => format!(
                                "模型来源 {} 不可用（当前无可用模型，请先运行 {}）",
                                s.bold(p),
                                s.accent("ftai login")
                            ),
                            Lang::En => format!(
                                "Provider {} is unavailable (no models loaded; run {} first)",
                                s.bold(p),
                                s.accent("ftai login")
                            ),
                        }
                    } else {
                        match lang {
                            Lang::Zh => format!(
                                "找不到模型来源 {}（可用：{}）。运行 {} 查看详情",
                                s.bold(p),
                                available.join("、"),
                                s.accent("ftai models")
                            ),
                            Lang::En => format!(
                                "Unknown provider {} (available: {}). Run {} for details",
                                s.bold(p),
                                available.join(", "),
                                s.accent("ftai models")
                            ),
                        }
                    });
                };
                if let Some(def) = self.effective_default()
                    && def.provider == found.name
                {
                    return Ok(def);
                }
                let first = found
                    .models
                    .first()
                    .expect("Catalog::from_value filters empty providers");
                Ok(Selection {
                    provider: found.name.clone(),
                    model: first.id.clone(),
                })
            }
        }
    }
}

/// 从宿主读取当前模型目录；若刚启动目录为空，则最多等待 [`CATALOG_WAIT`] 接收一次路由更新。
pub async fn fetch(client: &Client) -> Result<(Value, Catalog), CallError> {
    let raw = client.call("models.catalog", Value::Null).await?;
    let catalog = Catalog::from_value(&raw);
    if !catalog.providers.is_empty() {
        return Ok((raw, catalog));
    }
    let mut watch = client.subscribe("models.watch", Value::Null);
    let deadline = tokio::time::sleep(CATALOG_WAIT);
    tokio::pin!(deadline);
    let mut latest = (raw, catalog);
    loop {
        tokio::select! {
            () = &mut deadline => return Ok(latest),
            item = watch.next() => match item {
                Some(Ok(val)) => {
                    let parsed = Catalog::from_value(&val);
                    let ready = !parsed.providers.is_empty();
                    latest = (val, parsed);
                    if ready {
                        return Ok(latest);
                    }
                }
                _ => return Ok(latest),
            }
        }
    }
}

/// 快速读取模型目录，不等待（供 `doctor`、`__complete` 等只读检查使用）。
pub async fn fetch_now(client: &Client) -> Result<Catalog, CallError> {
    let raw = client.call("models.catalog", Value::Null).await?;
    Ok(Catalog::from_value(&raw))
}

/// `ftai models [--json]` 入口。
pub async fn list(text: Text, json_output: bool) -> anyhow::Result<ExitCode> {
    let (_, client) = super::connect(text).await?;
    let (raw, catalog) = fetch(&client).await?;
    if json_output {
        say!("{}", serde_json::to_string_pretty(&raw)?);
        return Ok(ExitCode::SUCCESS);
    }

    if catalog.providers.is_empty() {
        // 检查是否未登录，给出最直接的下一步指引
        let signed_in = flow::pushed(&mut client.subscribe("ftaiAccount.watch", Value::Null))
            .await
            .ok()
            .and_then(|a| flow::signed_in_name(&a))
            .is_some();
        let s = text.style();
        let msg = match (text.lang(), signed_in) {
            (Lang::Zh, false) => format!(
                "{}。请先运行 {} 登录 FtAi 账号。",
                s.warn("当前未登录，暂无可用模型"),
                s.accent("ftai login")
            ),
            (Lang::Zh, true) => format!(
                "{}。请运行 {} 检查模型凭据或网络连接。",
                s.warn("当前账号暂无可用模型"),
                s.accent("ftai doctor")
            ),
            (Lang::En, false) => format!(
                "{}. Run {} to sign in first.",
                s.warn("Not signed in; no models available"),
                s.accent("ftai login")
            ),
            (Lang::En, true) => format!(
                "{}. Run {} to check credentials or network status.",
                s.warn("No models are currently available for this account"),
                s.accent("ftai doctor")
            ),
        };
        say!("{msg}");
        return Ok(ExitCode::SUCCESS);
    }

    say!("{}", render_catalog(text, &catalog));
    Ok(ExitCode::SUCCESS)
}

/// 将模型目录排版为清晰易读的终端列表。
pub fn render_catalog(text: Text, catalog: &Catalog) -> String {
    let s = text.style();
    let lang = text.lang();
    let default = catalog.effective_default();

    let mut out = format!(
        "{}\n",
        s.bold(match lang {
            Lang::Zh => "可用模型（* 为当前默认模型）",
            Lang::En => "Available models (* marks the current default)",
        })
    );

    let id_col = catalog
        .providers
        .iter()
        .flat_map(|p| p.models.iter())
        .map(|m| display_width(&m.id))
        .max()
        .unwrap_or(16)
        .min(34)
        + 3;
    let name_col = catalog
        .providers
        .iter()
        .flat_map(|p| p.models.iter())
        .map(|m| display_width(&m.name))
        .max()
        .unwrap_or(16)
        .min(30)
        + 3;

    for provider in &catalog.providers {
        out += &format!(
            "\n{} {}\n",
            s.bold(&provider.display_name),
            s.dim(&format!("({})", provider.name))
        );
        for model in &provider.models {
            let is_default = default
                .as_ref()
                .is_some_and(|d| d.provider == provider.name && d.model == model.id);
            let marker = if is_default {
                s.good("*")
            } else {
                " ".to_owned()
            };
            let id_styled = if is_default {
                s.accent(&model.id)
            } else {
                s.bold(&model.id)
            };
            let id_gap = " ".repeat(id_col.saturating_sub(display_width(&model.id)).max(2));
            let name_gap = " ".repeat(name_col.saturating_sub(display_width(&model.name)).max(2));
            let effort = if model.reasoning_efforts.is_empty() {
                String::new()
            } else {
                let label = match lang {
                    Lang::Zh => "推理强度: ",
                    Lang::En => "reasoning: ",
                };
                s.dim(&format!("{label}{}", model.reasoning_efforts.join(", ")))
            };
            out += &format!(
                "  {marker} {id_styled}{id_gap}{}{name_gap}{effort}\n",
                model.name
            );
        }
    }

    let sample_model = default
        .as_ref()
        .map(|d| d.model.as_str())
        .or_else(|| {
            catalog
                .providers
                .first()?
                .models
                .first()
                .map(|m| m.id.as_str())
        })
        .unwrap_or("deepseek-v4");

    out += &match lang {
        Lang::Zh => format!(
            "\n{}:\n  {}    使用默认模型直接执行\n  {}    指定模型执行",
            s.bold("用法示例"),
            s.accent("ftai run \"你的任务\""),
            s.accent(&format!("ftai run -m {sample_model} \"你的任务\"")),
        ),
        Lang::En => format!(
            "\n{}:\n  {}    Run with your default model\n  {}    Run with a specific model",
            s.bold("Examples"),
            s.accent("ftai run \"your task\""),
            s.accent(&format!("ftai run -m {sample_model} \"your task\"")),
        ),
    };
    out
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;
    use crate::style::Style;

    fn sample_catalog() -> Catalog {
        Catalog::from_value(&json!({
            "providers": [
                {
                    "name": "ftai",
                    "displayName": "FtAi",
                    "models": [
                        { "id": "deepseek-v4-flash", "name": "DeepSeek V4 Flash", "reasoningEfforts": ["low", "high"] },
                        { "id": "shared-model", "name": "Shared Model", "reasoningEfforts": [] }
                    ]
                },
                {
                    "name": "anthropic",
                    "displayName": "Anthropic",
                    "models": [
                        { "id": "claude-sonnet", "name": "Claude Sonnet", "reasoningEfforts": ["medium", "high"] },
                        { "id": "shared-model", "name": "Shared Model", "reasoningEfforts": [] }
                    ]
                }
            ],
            "defaultSelection": { "providerName": "ftai", "model": "deepseek-v4-flash" }
        }))
    }

    #[test]
    fn resolves_default_single_and_shorthand_models() {
        let zh = Text::new(Lang::Zh, Style::PLAIN);
        let cat = sample_catalog();
        assert_eq!(
            cat.resolve(None, None, zh).unwrap(),
            Selection {
                provider: "ftai".into(),
                model: "deepseek-v4-flash".into(),
            }
        );
        assert_eq!(
            cat.resolve(None, Some("claude-sonnet"), zh).unwrap(),
            Selection {
                provider: "anthropic".into(),
                model: "claude-sonnet".into(),
            }
        );
        assert_eq!(
            cat.resolve(None, Some("anthropic/shared-model"), zh)
                .unwrap(),
            Selection {
                provider: "anthropic".into(),
                model: "shared-model".into(),
            }
        );
        // 多来源同名模型要求用户指定 -p
        let err = cat.resolve(None, Some("shared-model"), zh).unwrap_err();
        assert!(err.contains("ftai") && err.contains("anthropic"));
        // 拼写错误给出相近模型建议
        let typo = cat.resolve(None, Some("claude-sonet"), zh).unwrap_err();
        assert!(typo.contains("claude-sonnet"));
    }
}
