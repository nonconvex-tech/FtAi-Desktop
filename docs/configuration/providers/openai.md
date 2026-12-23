---
description: 在 FtAi Desktop 中配置 OpenAI 官方 API，同时支持 Chat Completions 与 Responses 协议。
---

# 配置 OpenAI

通过 **OpenAI** 预设可直接连接 OpenAI 官方 API。FtAi Desktop 会自动为 GPT-5 及以上模型预选 `Responses` 协议（支持原生思考与缓存），其余模型默认走 `Chat Completions`。

## 配置步骤

### 1. 登录 OpenAI Platform

前往 [OpenAI Platform](https://platform.openai.com/) 登录你的开发者账号（API 计费与 ChatGPT Plus 订阅独立）。

### 2. 确认账单与额度

在 Billing 页面确认已绑定支付方式并具备可用 API 余额。

### 3. 创建 API Key

前往 [OpenAI API Keys](https://platform.openai.com/api-keys) 创建新的 Secret Key 并复制保存。

### 4. 在 FtAi Desktop 中接入

1. 打开 **「设置 → 模型」**，在「云端模型服务」中点击 **「OpenAI」**。
2. 粘贴 API Key，核对「请求地址」预览。
3. 点击 **「验证并获取模型」**，勾选需要使用的模型后点击 **「保存」**。
4. 回到对话界面，在模型选择器中切换到 OpenAI 下的模型即可使用。

## 配置参数

| 配置项 | 值 |
| --- | --- |
| **Chat Completions** | `https://api.openai.com/v1/chat/completions` |
| **Responses** | `https://api.openai.com/v1/responses`（GPT-5 及以上自动预选） |
| **API Key 管理页** | [https://platform.openai.com/api-keys](https://platform.openai.com/api-keys) |

## 注意事项

- 如当前网络无法直连 `api.openai.com`，请先在 [网络、代理与存储管理](../network-and-storage.md) 中配置代理，自定义模型的请求会自动遵循应用代理设置。
- GPT-5、GPT-6 系列的「回复长度」默认为「简短」。如需更详细的回复，可在模型行右侧展开参数，改为「适中」或「详细」。
- 若某些特定模型需要手动切换 `Chat Completions` 与 `Responses`，可在模型行右侧展开参数调整。

返回 [模型接入指南](../providers.md)。
