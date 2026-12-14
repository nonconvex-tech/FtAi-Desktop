---
description: 在 FtAi Desktop 中配置 OpenRouter，使用单个 API Key 同时调用 Claude、Gemini、GPT、DeepSeek 等数百个模型，并自动匹配原生协议。
---

# 配置 OpenRouter

**OpenRouter** 是多模型聚合网关，使用同一个 API Key 即可调用 Claude、Gemini、GPT、DeepSeek、GLM、Kimi 等主流模型。FtAi Desktop 的 OpenRouter 预设已内置三种协议端点，会自动为不同模型分流原生协议。

## 配置步骤

### 1. 注册并登录 OpenRouter

前往 [OpenRouter 官网](https://openrouter.ai/) 注册并登录账号。

### 2. 充值额度

在控制台的 Credits 页面充值可用额度（部分免费模型可在零余额下试用，但受速率限制）。

### 3. 创建 API Key

前往 [OpenRouter API Keys](https://openrouter.ai/settings/keys) 页面，点击创建新的 API Key 并妥善保存（密钥仅在创建时完整显示一次）。

> [!TIP]
> 建议为桌面端单独创建一个 API Key，并按需设置消费上限（Credit Limit），便于随时轮换或吊销。

### 4. 在 FtAi Desktop 中接入

1. 打开 **「设置 → 模型」**，在「云端模型服务」中点击 **「OpenRouter」**。
2. 粘贴 API Key，确认「请求地址」预览正常。
3. 点击 **「验证并获取模型」**。拉取成功后，系统会自动预选一组常用推荐模型（最新 Claude、Gemini、DeepSeek、GLM、Kimi 别名），你也可以通过上方搜索框增减勾选。
4. 点击 **「保存」**，回到对话界面在模型选择器中切换使用。

## 配置参数

| 配置项 | 值 |
| --- | --- |
| **Chat Completions** | `https://openrouter.ai/api/v1/chat/completions`（默认协议与模型列表拉取地址） |
| **Responses** | `https://openrouter.ai/api/v1/responses`（GPT-5 及以上自动预选） |
| **Anthropic Messages** | `https://openrouter.ai/api/v1/messages`（Claude 系列自动预选） |
| **API Key 管理页** | [https://openrouter.ai/settings/keys](https://openrouter.ai/settings/keys) |

## 注意事项

- 由于 OpenRouter 模型目录较大，拉取后只会自动勾选常用推荐模型，其余模型保留在列表中供按需搜索勾选，不会一次性塞满模型选择器。
- 不同上游模型对图片输入与思考强度的支持情况以 OpenRouter 返回的模型元数据为准，也可在展开模型参数后手动调整。

返回 [模型接入指南](../providers.md)。
