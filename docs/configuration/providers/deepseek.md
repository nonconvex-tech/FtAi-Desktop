---
description: 在 FtAi Desktop 中配置 DeepSeek 开放平台官方 API，了解账号充值、创建 API Key 与接入步骤。
---

# 配置 DeepSeek

通过 **DeepSeek** 预设可直接接入 DeepSeek 开放平台官方 API，支持 DeepSeek 对话与推理系列模型。

## 配置步骤

### 1. 注册并登录 DeepSeek 开放平台

前往 [DeepSeek 开放平台](https://platform.deepseek.com/) 注册并登录账号。

### 2. 确认账户余额

在控制台「充值」页面确认账户内有可用余额。

### 3. 创建 API Key

前往 [API Keys](https://platform.deepseek.com/api_keys) 页面，点击「创建 API key」并复制保存（密钥仅在创建时显示一次，请妥善保管）。

### 4. 在 FtAi Desktop 中接入

1. 打开 **「设置 → 模型」**，在「云端模型服务」中点击 **「DeepSeek」**。
2. 粘贴 API Key，确认「请求地址」显示为 `https://api.deepseek.com/chat/completions`。
3. 点击 **「验证并获取模型」**，勾选要使用的模型（如 `deepseek-chat`、`deepseek-reasoner` 等）并点击 **「保存」**。
4. 回到对话界面，在模型选择器中切换到 DeepSeek 下的模型即可使用。

## 配置参数

| 配置项 | 值 |
| --- | --- |
| **接口协议** | `Chat Completions` |
| **Base URL** | `https://api.deepseek.com` |
| **实际请求地址** | `https://api.deepseek.com/chat/completions` |
| **API Key 管理页** | [https://platform.deepseek.com/api_keys](https://platform.deepseek.com/api_keys) |

## 注意事项

- 若所选模型不支持图片输入，请在展开模型参数后保持「支持图片」关闭，避免发送图片时报错。
- 遇到 `402` 报错时，请前往 DeepSeek 开放平台检查账户余额。

返回 [模型接入指南](../providers.md)。
