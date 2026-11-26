# 模型设置：使用自己的 API Key（BYOK）

设置 →「模型」页（`ModelsSettings.tsx`、`lib/provider-presets.ts`、`plugins/providers/src/{profile,discovery}.rs`、`crates/llm/`）支持用户自带 API Key 接入云端预设、本机模型服务或其他兼容服务。

## 页面结构与预设规则

- **三段列表**：①一方插件经内部入口 `registerManagedModelExtension` 登记的托管模型服务（没有登记时不显示这一段）；②「已接入」（显示品牌图标、模型数，自定义服务附首个地址，不标协议；需 Key 但缺凭据标「缺少 API Key」）；③「使用自己的 API Key」（未接入的预设服务商 + 末尾「其他兼容服务」）。
- **内置预设（仅前端概念）**：OpenRouter（Chat Completions / Responses `https://openrouter.ai/api/v1`、Anthropic Messages `https://openrouter.ai/api`；推荐模型为 5 个 `~...-latest` 别名）、Anthropic（`https://api.anthropic.com`）、Google Gemini（`https://generativelanguage.googleapis.com/v1beta`）、DeepSeek（`https://api.deepseek.com`）、智谱 GLM（`https://open.bigmodel.cn/api/paas/v4`）、Kimi Code 国内/国际（预填 `kimi-for-coding`），以及本机预设 Ollama（`http://localhost:11434/v1`）与 LM Studio（`http://localhost:1234/v1`）。
  - 保存后均为标准第三方路由，通过首个地址与协议识别回预设；已接入预设从可添加清单移除（需第二个 Key 时走「其他兼容服务」），重名自动加 ` 2`/` 3`。
  - 云端预设仅露出 API Key（不改名不改地址）；本机预设露出地址与选填 Key（不填 Key 时请求不带 `Authorization`）。

## 多协议端点、能力与思考参数不变量

- **多协议地址**：单个服务可配置最多 4 条地址（OpenAI Chat Completions、OpenAI Responses、Anthropic Messages、Google Gemini API 各至多一条，至少一条），首个地址用于拉取 `/models`。
  - 多地址时每个模型可单独选协议（仅标不走首协议的模型），默认按模型 id 推导：含 `claude` → Anthropic Messages、含 `gemini` → Gemini API、`gpt-5` 及以后 → Responses，其余或无对应地址走首协议。删除地址时将依赖它的模型回退至默认协议。
- **自定义请求头**：仅在自定义服务「高级选项」（默认收起，已填请求头时展开）提供，明文存于配置文件，请求与拉模型均携带并在同名时覆盖默认头。
- **获取模型与本机上下文**：获取模型默认全选（OpenRouter 预设仅默认勾推荐模型并置顶）；Google Gemini API 请求 `{baseURL}/models?pageSize=1000`（带 `x-goog-api-key`），按 `supportedGenerationMethods` 过滤仅保留支持 `generateContent` 的模型，并读取 `inputTokenLimit`/`outputTokenLimit`/`thinking`；本机服务 `/models` 缺上下文长度时默认记 `64,000`（`LOCAL_CONTEXT_WINDOW`），保证压缩及时触发。
- **模型能力开关**：表单新增模型默认开启「支持图片」与「支持思考强度」（拉取清单明确标注不支持的照清单关闭）；宿主侧以已保存字段为准，未声明一律按不支持处理。
- **思考参数格式**：
  - Chat Completions（`crates/llm/src/completions.rs`）：按 API 地址自动适配厂商格式（DeepSeek、智谱、Together、OpenRouter 各走专属字段，Moonshot/Grok/Cloudflare Gateway/NVIDIA/蚂蚁百灵不发，其余发顶层 `reasoning_effort`）。
  - Google Gemini API（`crates/llm/src/gemini.rs`）：`baseURL` 含版本路径（默认 `https://generativelanguage.googleapis.com/v1beta`），鉴权头 `x-goog-api-key`，请求 `{baseURL}/models/{model}:streamGenerateContent?alt=sse`；Gemini 3/4、Gemma 4 与 `-latest` 别名发 `thinkingConfig.thinkingLevel`（其中 Gemini 3.0 Pro 仅支持 `LOW`/`HIGH`，`medium`/`xhigh` 映射至 `HIGH`），Gemini 2.5 发 `thinkingBudget`（2.5 Pro 2048/8192/32768，2.5 Flash/Lite 2048/8192/24576），其余发 `-1` 动态思考；未开思考或未选档位时不发 `thinkingConfig`；`thoughtSignature` 在正文、思考与工具调用上均持久化到重放状态，仅同模型且为合法 base64 时回放；工具参数走 `parametersJsonSchema` 并将字符串/数字 `const` 改写为单值 `enum`。
- **保存导航与兼容**：新建保存返回列表，编辑保存留在原页；历史单地址配置无需迁移直接按单协议读取。
