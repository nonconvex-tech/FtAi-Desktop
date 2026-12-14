---
description: 在 FtAi Desktop 中配置 Google Gemini（Google AI Studio）官方 API，使用原生 Gemini API 协议调用 Gemini 系列模型。
---

# 配置 Google Gemini

通过 **Google Gemini** 预设可使用原生 `Gemini API` 协议接入 Google AI Studio 官方接口，拉取模型时会自动过滤非对话类模型（如 embedding / imagen），仅保留支持文本与多模态对话的模型。

## 配置步骤

### 1. 登录 Google AI Studio

前往 [Google AI Studio](https://aistudio.google.com/) 登录 Google 账号。

### 2. 创建 API Key

前往 [API Key 页面](https://aistudio.google.com/apikey) 创建或复制已有的 Gemini API Key（免费层级受地区与速率限制，高频使用建议在控制台绑定计费项目）。

### 3. 在 FtAi Desktop 中接入

1. 打开 **「设置 → 模型」**，在「云端模型服务」中点击 **「Google Gemini」**。
2. 粘贴 API Key，确认「请求地址」预览正常。
3. 点击 **「验证并获取模型」**，勾选需要使用的 Gemini 模型并点击 **「保存」**。
4. 回到对话界面，在模型选择器中切换使用。

## 配置参数

| 配置项 | 值 |
| --- | --- |
| **接口协议** | `Gemini API` |
| **Base URL** | `https://generativelanguage.googleapis.com/v1beta` |
| **实际请求地址** | `https://generativelanguage.googleapis.com/v1beta/models/{model}:streamGenerateContent?alt=sse` |
| **API Key 管理页** | [https://aistudio.google.com/apikey](https://aistudio.google.com/apikey) |

## 注意事项

- 若网络环境无法直连 Google API，请先在 [网络、代理与存储管理](../network-and-storage.md) 中开启代理。
- 验证模型列表时如遇到地区受限报错，请确认代理出口所在地区在 Google AI Studio 支持范围内。

返回 [模型接入指南](../providers.md)。
