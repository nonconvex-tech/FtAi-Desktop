//! FTAI 服务端（ftai.chat）上的接口：FTAI 模型清单、配置中心的配置、联网搜索、额度、
//! 登录主体套餐与业务埋点，照 0.12 的 `ftai-api.ts`，路径、请求头与解析照旧。

use std::time::Duration;

use ftai_llm::routes::{ModelDescription, ModelTag};
use ftai_remote::RemoteError;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};

use crate::http::{
    Clients, REQUEST_TIMEOUT, invalid_request, invalid_response, login_headers, read_body,
    read_json, send, signed_out, unreachable,
};
use crate::types::{
    CreditDirection, CreditOverviewQuery, CreditRecordsQuery, CreditSource, TrackingProperties,
};

/// 模型网关的 OpenAI 兼容端点。
pub const LLM_GATEWAY_PATH: &str = "/api/v1/llm";
const FTAI_MODELS_PATH: &str = "/api/v1/llm/models";
const FINANCE_AI_MODELS_PATH: &str = "/api/v1/llm/models/finance-ai";
const SYSTEM_CONFIGS_PATH: &str = "/api/v1/system/configs/";
const DESKTOP_FEATURES_PATH: &str = "/api/v1/desktop/features";
/// TS 插件市场的目录（服务端按账号、版本与平台过滤）。
const DESKTOP_PLUGIN_MARKET_PATH: &str = "/api/v1/desktop/plugin-market";
/// 市场里一个版本的 README，可见范围同目录。
const DESKTOP_PLUGIN_MARKET_README_PATH: &str = "/api/v1/desktop/plugin-market/readme";
/// 数据源市场的目录。
const DESKTOP_DATA_SOURCE_MARKET_PATH: &str = "/api/v1/desktop/data-source-market";
/// 能力包市场的目录。
const DESKTOP_PACK_MARKET_PATH: &str = "/api/v1/desktop/pack-market";
const WEB_SEARCH_PATH: &str = "/api/v1/llm/web_search";
const AI_QUOTA_PATH: &str = "/api/v1/usage/ai-token";
const CREDIT_RECORDS_PATH: &str = "/api/v1/usage/credits/records";
const CREDIT_OVERVIEW_PATH: &str = "/api/v1/usage/credits/overview";
const JOINED_COMPANIES_PATH: &str = "/api/v1/team/joined_companies";
const FTSHARE_API_KEY_PATH: &str = "/api/v1/ft-api/key";
const EVENT_PATH: &str = "/api/v1/event";
/// 联网搜索的超时，与 0.12 组合包里 tool-web 的 `searchTimeoutMs` 一致。
const WEB_SEARCH_TIMEOUT: Duration = Duration::from_secs(60);
/// 埋点的平台字段：桌面端固定为它。
const TRACKING_PLATFORM: &str = "desktop";

/// 宿主插件经 [`FtaiApi::request`] 发请求的选项。
#[derive(Debug, Clone, Default)]
pub struct FtaiRequestInit {
    /// 缺省为 GET。
    pub method: Option<reqwest::Method>,
    pub body: Option<RequestBody>,
    pub headers: Vec<(String, String)>,
    /// 缺省为 15 秒。
    pub timeout: Option<Duration>,
}

/// [`FtaiRequestInit`] 的请求体。
#[derive(Debug, Clone)]
pub enum RequestBody {
    /// 按 JSON 发送。
    Json(Value),
    /// 按 `multipart/form-data` 发送（如反馈上传附件），字段按顺序。
    Form(Vec<FormPart>),
}

/// multipart 请求体的一个字段。
#[derive(Debug, Clone)]
pub enum FormPart {
    Text {
        name: String,
        value: String,
    },
    File {
        name: String,
        file_name: String,
        /// 如 `image/png`；不是合法的媒体类型时请求失败（`ftai-account/invalid-request`）。
        content_type: String,
        bytes: Vec<u8>,
    },
}

fn multipart(parts: Vec<FormPart>) -> Result<reqwest::multipart::Form, RemoteError> {
    let mut form = reqwest::multipart::Form::new();
    for part in parts {
        form = match part {
            FormPart::Text { name, value } => form.text(name, value),
            FormPart::File {
                name,
                file_name,
                content_type,
                bytes,
            } => {
                let file = reqwest::multipart::Part::bytes(bytes)
                    .file_name(file_name)
                    .mime_str(&content_type)
                    .map_err(|_| {
                        invalid_request(format!("invalid content type `{content_type}`"))
                    })?;
                form.part(name, file)
            }
        };
    }
    Ok(form)
}

/// 联网搜索的一条结果；服务端的每个字段都可能缺，缺的是空串。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WebSearchHit {
    pub title: String,
    pub site_name: String,
    pub url: String,
    pub content: String,
}

/// 服务端清单里的一个模型。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ServerModel {
    pub id: String,
    pub name: String,
    /// 输出上限；服务端的 `max_tokens` 语义不可靠，只认 `maxOutputTokens`。
    pub max_tokens: Option<u32>,
    pub context_window: Option<u32>,
    /// 是否使用 OpenAI Responses 协议；缺省为 Chat Completions。
    pub responses: bool,
    /// 模型选择器上的标识；这个版本不认识的取值已去掉。
    pub tags: Vec<ModelTag>,
    pub description: Option<ModelDescription>,
    /// 是否接受图片输入；服务端没有配置时为 None。
    pub images: Option<bool>,
    /// 支持的思考强度子集；服务端未配置时为 None（客户端按默认四档），空数组表示不支持思考强度。
    pub reasoning_efforts: Option<Vec<String>>,
}

fn positive_integer(value: Option<&Value>) -> Option<u32> {
    let number = value?.as_f64()?;
    (number.is_finite() && number > 0.0).then(|| number.floor().min(f64::from(u32::MAX)) as u32)
}

/// 清单可能是数组本身，也可能包在 `data` / `models` 里（最多两层）。
fn model_array(payload: &Value, depth: u32) -> Vec<Value> {
    if let Some(items) = payload.as_array() {
        return items.clone();
    }
    let Some(record) = payload.as_object().filter(|_| depth <= 2) else {
        return Vec::new();
    };
    if let Some(items) = record.get("data").and_then(Value::as_array) {
        return items.clone();
    }
    if let Some(items) = record.get("models").and_then(Value::as_array) {
        return items.clone();
    }
    record
        .get("data")
        .map_or_else(Vec::new, |data| model_array(data, depth + 1))
}

/// 解析模型清单：去重，忽略没有 id 的条目；字符串条目视为只有 id 的模型。
pub fn parse_model_list(payload: &Value) -> Vec<ServerModel> {
    let mut seen = std::collections::HashSet::new();
    let mut models = Vec::new();
    for item in model_array(payload, 0) {
        let fields = match item {
            Value::String(id) => {
                let mut fields = Map::new();
                fields.insert("id".into(), Value::String(id));
                fields
            }
            Value::Object(fields) => fields,
            _ => continue,
        };
        let id = fields
            .get("id")
            .and_then(Value::as_str)
            .map(str::trim)
            .unwrap_or_default()
            .to_owned();
        if id.is_empty() || !seen.insert(id.clone()) {
            continue;
        }
        let first = |keys: &[&str]| {
            keys.iter()
                .find_map(|key| fields.get(*key).filter(|value| !value.is_null()))
        };
        let name = first(&["displayName", "display_name", "name"])
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|name| !name.is_empty())
            .unwrap_or(&id)
            .to_owned();
        let text = |key: &str| {
            fields
                .get(key)
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|text| !text.is_empty())
                .map(str::to_owned)
        };
        // 服务端保证两种语言同时有或同时没有；万一缺了一种就都不显示，不让界面拿另一种语言顶替
        let description = text("description_zh")
            .zip(text("description_en"))
            .map(|(zh_cn, en_us)| ModelDescription { zh_cn, en_us });
        let reasoning_efforts = first(&["reasoningEfforts", "reasoning_efforts"])
            .and_then(Value::as_array)
            .map(|items| {
                let mut seen_efforts = std::collections::HashSet::new();
                items
                    .iter()
                    .filter_map(Value::as_str)
                    .map(str::trim)
                    .filter(|effort| {
                        !effort.is_empty() && seen_efforts.insert((*effort).to_owned())
                    })
                    .map(str::to_owned)
                    .collect::<Vec<_>>()
            });
        models.push(ServerModel {
            name,
            max_tokens: positive_integer(first(&["maxOutputTokens", "max_output_tokens"])),
            context_window: positive_integer(first(&[
                "contextWindow",
                "context_window",
                "context_length",
            ])),
            responses: first(&["wireApi", "wire_api"]).and_then(Value::as_str) == Some("responses"),
            tags: fields
                .get("tags")
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
                .filter_map(|tag| serde_json::from_value(tag.clone()).ok())
                .collect(),
            description,
            images: fields.get("supports_image_input").and_then(Value::as_bool),
            reasoning_efforts,
            id,
        });
    }
    models
}

#[derive(Clone)]
pub struct FtaiApi {
    /// FTAI 服务端地址，可带路径前缀，不带末尾的斜杠。
    pub base_url: String,
    clients: Clients,
}

/// 401 表示 FtAi 登录态失效；其余失败交给 [`read_json`] 分类。
async fn read_authorized(response: reqwest::Response) -> Result<Value, RemoteError> {
    if response.status().as_u16() == 401 {
        return Err(signed_out());
    }
    read_json(response).await
}

/// 同 JS 的 `encodeURIComponent`：字母、数字与 `-_.!~*'()` 原样，其余按 UTF-8 字节写成 `%XX`。
fn encode_uri_component(value: &str) -> String {
    value
        .bytes()
        .map(|byte| {
            if byte.is_ascii_alphanumeric() || b"-_.!~*'()".contains(&byte) {
                (byte as char).to_string()
            } else {
                format!("%{byte:02X}")
            }
        })
        .collect()
}

/// 额度记录请求的路径与查询串。
fn credit_records_path(query: &CreditRecordsQuery) -> String {
    let mut path = format!(
        "{CREDIT_RECORDS_PATH}?p={}&page_size={}&start={}&end={}",
        query.page,
        query.page_size,
        encode_uri_component(&query.start),
        encode_uri_component(&query.end),
    );
    if let Some(direction) = query.direction {
        path.push_str(match direction {
            CreditDirection::Income => "&direction=income",
            CreditDirection::Expense => "&direction=expense",
        });
    }
    path.push_str(credit_source_param(query.source));
    path
}

/// 界面只用合计，不用时间序列。按周分桶能查的跨度最长（366 天），与记录相同；按天只能查 92 天。
fn credit_overview_path(query: &CreditOverviewQuery) -> String {
    format!(
        "{CREDIT_OVERVIEW_PATH}?granularity=week&start={}&end={}{}",
        encode_uri_component(&query.start),
        encode_uri_component(&query.end),
        credit_source_param(query.source),
    )
}

fn credit_source_param(source: Option<CreditSource>) -> &'static str {
    match source {
        None => "",
        Some(CreditSource::Platform) => "&source=platform",
        Some(CreditSource::Desktop) => "&source=desktop",
        Some(CreditSource::ApiKey) => "&source=api_key",
    }
}

fn text(item: &Value, key: &str) -> String {
    item.get(key)
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_owned()
}

impl FtaiApi {
    pub fn new(base_url: String, clients: Clients) -> FtaiApi {
        FtaiApi {
            base_url: base_url.trim_end_matches('/').to_owned(),
            clients,
        }
    }

    /// 模型网关地址。
    pub fn gateway_url(&self) -> String {
        self.url(LLM_GATEWAY_PATH)
    }

    fn url(&self, path: &str) -> String {
        format!("{}{path}", self.base_url)
    }

    fn with_login(request: reqwest::RequestBuilder, token: &str) -> reqwest::RequestBuilder {
        login_headers(token)
            .into_iter()
            .fold(request, |request, (name, value)| {
                request.header(name, value)
            })
    }

    /// 免鉴权 GET JSON 接口并按标准信封解包，供账号扩展复用。
    pub async fn get_public_json(&self, path: &str) -> Result<Value, RemoteError> {
        let request = (self.clients.follow)().get(self.url(path));
        let response = send(request, &self.base_url, REQUEST_TIMEOUT).await?;
        read_json(response).await
    }

    /// 带登录态 POST JSON 接口并按标准信封解包（401 转 `signed_out`），供账号扩展复用。
    pub async fn post_authorized_json(
        &self,
        path: &str,
        token: &str,
        extra_headers: &[(&str, &str)],
        body: Option<&Value>,
    ) -> Result<Value, RemoteError> {
        let mut request = Self::with_login((self.clients.follow)().post(self.url(path)), token);
        for (name, value) in extra_headers {
            request = request.header(*name, *value);
        }
        if let Some(body) = body {
            request = request
                .header("content-type", "application/json")
                .body(body.to_string());
        }
        read_authorized(send(request, &self.base_url, REQUEST_TIMEOUT).await?).await
    }

    /// 当前主体可用的 FTAI 模型。服务端按新到旧排列，模型选择器沿用旧版本的顺序（倒序）。
    pub async fn list_ftai_models(&self, token: &str) -> Result<Vec<ServerModel>, RemoteError> {
        let request = Self::with_login(
            (self.clients.follow)().get(self.url(FTAI_MODELS_PATH)),
            token,
        );
        let response = send(request, &self.base_url, REQUEST_TIMEOUT).await?;
        let mut models = parse_model_list(&read_authorized(response).await?);
        models.reverse();
        Ok(models)
    }

    /// 当前主体可用的 Finance AI Assistant 模型，按服务端排序返回。
    pub async fn list_finance_ai_models(
        &self,
        token: &str,
    ) -> Result<Vec<ServerModel>, RemoteError> {
        let request = Self::with_login(
            (self.clients.follow)().get(self.url(FINANCE_AI_MODELS_PATH)),
            token,
        );
        let response = send(request, &self.base_url, REQUEST_TIMEOUT).await?;
        Ok(parse_model_list(&read_authorized(response).await?))
    }

    /// 服务端配置中心的一项配置。响应是配置值本身（不包信封），配置不存在时 404 → None。接口不要求登录；登录时带上令牌。
    pub async fn system_config(
        &self,
        key: &str,
        token: Option<&str>,
    ) -> Result<Option<Value>, RemoteError> {
        let path = format!("{SYSTEM_CONFIGS_PATH}{}", encode_uri_component(key));
        let response = self
            .request(&path, token, FtaiRequestInit::default())
            .await?;
        if response.status().as_u16() == 404 {
            return Ok(None);
        }
        Ok(Some(read_body(response).await?))
    }

    /// 这台客户端可用的功能（`GET /api/v1/desktop/features`，项目规格文档），服务端按账号、版本与平台算好；
    /// 响应原样返回（不包信封）。接口不要求登录；登录时带上令牌。
    pub async fn desktop_features(
        &self,
        token: Option<&str>,
        app_version: Option<&str>,
        platform: &str,
    ) -> Result<Value, RemoteError> {
        self.desktop_query(DESKTOP_FEATURES_PATH, token, app_version, platform, &[])
            .await
    }

    /// TS 插件市场的目录（响应原样）：服务端按账号、版本与平台算好能看到哪些插件。
    pub async fn desktop_plugin_market(
        &self,
        token: Option<&str>,
        app_version: Option<&str>,
        platform: &str,
    ) -> Result<Value, RemoteError> {
        self.desktop_query(
            DESKTOP_PLUGIN_MARKET_PATH,
            token,
            app_version,
            platform,
            &[],
        )
        .await
    }

    /// TS 插件市场里一个版本的 README（响应原样 `{ readme }`）。服务端按目录的同一套规则判断看不看得到，看不到、没有这个版本或
    /// 这个版本没有 README 时回 404。
    pub async fn desktop_plugin_market_readme(
        &self,
        token: Option<&str>,
        app_version: Option<&str>,
        platform: &str,
        package: &str,
        version: &str,
    ) -> Result<Value, RemoteError> {
        self.desktop_query(
            DESKTOP_PLUGIN_MARKET_README_PATH,
            token,
            app_version,
            platform,
            &[("package", package), ("packageVersion", version)],
        )
        .await
    }

    /// 数据源市场的目录（响应原样）：服务端按账号、版本与平台算好能看到哪些数据源。
    pub async fn desktop_data_source_market(
        &self,
        token: Option<&str>,
        app_version: Option<&str>,
        platform: &str,
    ) -> Result<Value, RemoteError> {
        self.desktop_query(
            DESKTOP_DATA_SOURCE_MARKET_PATH,
            token,
            app_version,
            platform,
            &[],
        )
        .await
    }

    /// 能力包市场的目录（响应原样）：服务端按账号、版本与平台算好能看到哪些能力包。
    pub async fn desktop_pack_market(
        &self,
        token: Option<&str>,
        app_version: Option<&str>,
        platform: &str,
    ) -> Result<Value, RemoteError> {
        self.desktop_query(DESKTOP_PACK_MARKET_PATH, token, app_version, platform, &[])
            .await
    }

    /// 按这台客户端的版本与平台取一份桌面端专属的 JSON；带令牌时服务端按当前主体算，未登录也能取。`extra` 是接在后面的查询参数。
    async fn desktop_query(
        &self,
        base: &str,
        token: Option<&str>,
        app_version: Option<&str>,
        platform: &str,
        extra: &[(&str, &str)],
    ) -> Result<Value, RemoteError> {
        let mut path = format!("{base}?platform={}", encode_uri_component(platform));
        if let Some(version) = app_version {
            path.push_str(&format!("&version={}", encode_uri_component(version)));
        }
        for (key, value) in extra {
            path.push_str(&format!("&{key}={}", encode_uri_component(value)));
        }
        let response = self
            .request(&path, token, FtaiRequestInit::default())
            .await?;
        read_body(response).await
    }

    /// FTAI 联网搜索：`POST /api/v1/llm/web_search`，请求 `{ query, limit? }`，响应 `{ results: [...] }`。带着登录令牌、拒绝重定向。
    /// 响应里没有 `results` 列表时按响应无效报错：当成 0 条结果的话，模型只会以为没搜到，问题就被藏住了。
    pub async fn web_search(
        &self,
        token: &str,
        query: &str,
        limit: Option<u32>,
    ) -> Result<Vec<WebSearchHit>, RemoteError> {
        let body = match limit {
            Some(limit) => json!({ "query": query, "limit": limit }),
            None => json!({ "query": query }),
        };
        let response = self
            .request(
                WEB_SEARCH_PATH,
                Some(token),
                FtaiRequestInit {
                    method: Some(reqwest::Method::POST),
                    body: Some(RequestBody::Json(body)),
                    timeout: Some(WEB_SEARCH_TIMEOUT),
                    ..FtaiRequestInit::default()
                },
            )
            .await?;
        if response.status().as_u16() == 401 {
            return Err(signed_out());
        }
        let payload = read_body(response).await?;
        let Some(results) = payload.get("results").and_then(Value::as_array) else {
            return Err(invalid_response("search response has no results list"));
        };
        Ok(results
            .iter()
            .filter(|item| item.is_object())
            .map(|item| WebSearchHit {
                title: text(item, "title"),
                site_name: text(item, "site_name"),
                url: text(item, "url"),
                content: text(item, "content"),
            })
            .collect())
    }

    /// 发一个请求，状态码与响应体交给调用方。带令牌时拒绝重定向：自定义的登录头在跨站跳转时不会被剥掉，跟过去就把令牌交给了
    /// 别处（同 fetch 的 `redirect: 'error'`，按不可达处理）。
    pub async fn request(
        &self,
        path: &str,
        token: Option<&str>,
        init: FtaiRequestInit,
    ) -> Result<reqwest::Response, RemoteError> {
        let client = match token {
            Some(_) => (self.clients.no_redirect)(),
            None => (self.clients.follow)(),
        };
        let mut request = client
            .request(init.method.unwrap_or(reqwest::Method::GET), self.url(path))
            .header("accept", "application/json");
        if let Some(token) = token {
            request = Self::with_login(request, token);
        }
        for (name, value) in &init.headers {
            request = request.header(name, value);
        }
        match init.body {
            Some(RequestBody::Json(body)) => {
                request = request
                    .header("content-type", "application/json")
                    .body(body.to_string());
            }
            // 边界与 content-type 由 reqwest 生成；各字段长度已知，带 content-length
            Some(RequestBody::Form(parts)) => request = request.multipart(multipart(parts)?),
            None => {}
        }
        let response = send(
            request,
            &self.base_url,
            init.timeout.unwrap_or(REQUEST_TIMEOUT),
        )
        .await?;
        if token.is_some() && response.status().is_redirection() {
            return Err(unreachable(&self.base_url));
        }
        Ok(response)
    }

    /// 当前登录主体本周期的 AI 额度，原样返回（不包信封）。401 与 403 按登录失效（旧版界面同样如此）。
    pub async fn quota(&self, token: &str) -> Result<Value, RemoteError> {
        let response = self
            .request(AI_QUOTA_PATH, Some(token), FtaiRequestInit::default())
            .await?;
        if matches!(response.status().as_u16(), 401 | 403) {
            return Err(signed_out());
        }
        read_body(response).await
    }

    /// 当前登录主体的一页额度记录，原样返回（不包信封）。只有 401 按登录失效：参数不对或没有权限都不该让用户重新登录。
    pub async fn credit_records(
        &self,
        token: &str,
        query: &CreditRecordsQuery,
    ) -> Result<Value, RemoteError> {
        self.credits(&credit_records_path(query), token).await
    }

    /// 一段时间内的额度消耗合计，原样返回。
    pub async fn credit_overview(
        &self,
        token: &str,
        query: &CreditOverviewQuery,
    ) -> Result<Value, RemoteError> {
        self.credits(&credit_overview_path(query), token).await
    }

    async fn credits(&self, path: &str, token: &str) -> Result<Value, RemoteError> {
        let response = self
            .request(path, Some(token), FtaiRequestInit::default())
            .await?;
        if response.status().as_u16() == 401 {
            return Err(signed_out());
        }
        read_body(response).await
    }

    /// 个人与各公司主体的当前套餐（joined_companies），原样返回。
    pub async fn joined_companies(&self, token: &str) -> Result<Value, RemoteError> {
        let response = self
            .request(
                JOINED_COMPANIES_PATH,
                Some(token),
                FtaiRequestInit::default(),
            )
            .await?;
        if response.status().as_u16() == 401 {
            return Err(signed_out());
        }
        read_body(response).await
    }

    /// 当前用户的 FTShare 长期 API Key（`GET /api/v1/ft-api/key`）：服务端按当前登录用户自动初始化并同步权益，返回完整用户
    /// 概览（不包信封）；取 `apikeys` 里第一条已启用且 `token` 非空的记录，没有可用 Key 时为 None。只给宿主里的内置数据源用，
    /// 不开放给界面与第三方插件。
    pub async fn ftshare_api_key(&self, token: &str) -> Result<Option<String>, RemoteError> {
        let response = self
            .request(
                FTSHARE_API_KEY_PATH,
                Some(token),
                FtaiRequestInit::default(),
            )
            .await?;
        if response.status().as_u16() == 401 {
            return Err(signed_out());
        }
        let payload = read_body(response).await?;
        let Some(keys) = payload.get("apikeys").and_then(Value::as_array) else {
            return Err(invalid_response(
                "ftshare api key response has no apikeys list",
            ));
        };
        let active = keys.iter().find_map(|entry| {
            let enabled = entry.get("enabled").and_then(Value::as_bool)?;
            if !enabled {
                return None;
            }
            entry
                .get("token")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|value| !value.is_empty())
                .map(str::to_owned)
        });
        Ok(active)
    }

    /// 自愿参与的统计与登录事件隔离：无登录头，不跟随重定向，不记录载荷或错误详情。
    pub(crate) async fn report_activity(&self, payload: &crate::activity::Payload<'_>) -> bool {
        let request = (self.clients.no_redirect)()
            .post(self.url("/api/v1/desktop/activity"))
            .header("content-type", "application/json")
            .body(serde_json::to_vec(payload).expect("scalar activity payload"));
        send(request, &self.base_url, Duration::from_secs(3))
            .await
            .is_ok_and(|response| response.status() == reqwest::StatusCode::NO_CONTENT)
    }

    /// 发一条埋点事件，带上平台与应用版本。服务端 200 只代表已受理，响应体不读。返回服务端是否受理。
    pub async fn track(
        &self,
        token: &str,
        event: &str,
        properties: &TrackingProperties,
        app_version: Option<&str>,
    ) -> Result<bool, RemoteError> {
        let mut body = json!({ "event": event, "platform": TRACKING_PLATFORM });
        if let Some(version) = app_version {
            body["app_version"] = Value::from(version);
        }
        body["properties"] = Value::Object(properties.clone());
        let response = self
            .request(
                EVENT_PATH,
                Some(token),
                FtaiRequestInit {
                    method: Some(reqwest::Method::POST),
                    body: Some(RequestBody::Json(body)),
                    ..FtaiRequestInit::default()
                },
            )
            .await?;
        Ok(response.status().is_success())
    }
}
