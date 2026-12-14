---
description: 在 FtAi Desktop 中配置 Anthropic 官方 API，使用原生 Anthropic Messages 协议调用 Claude 系列模型。
---

# 配置 Anthropic

通过 **Anthropic** 预设可使用原生 `Anthropic Messages` 协议直连 Anthropic 官方 API，完整支持 Claude 系列的扩展思考、Prompt Caching 与多模态视觉能力。

## 配置步骤

### 1. 登录 Claude Console

前往 [Claude Console](https://platform.claude.com/) 登录开发者账号（API 额度与 Claude.ai 网页订阅独立）。

### 2. 充值 API 额度

在控制台 Billing 页面完成充值并确认具备可用额度。

### 3. 创建 API Key

前往 [API Keys](https://platform.claude.com/settings/keys) 创建新的密钥并妥善保存。

### 4. 在 FtAi Desktop 中接入

1. 打开 **「设置 → 模型」**，在「云端模型服务」中点击 **「Anthropic」**。
2. 粘贴 API Key，确认「请求地址」显示为 `https://api.anthropic.com/v1/messages`。
3. 点击 **「验证并获取模型」**，勾选所需 Claude 模型（图片与思考能力会按接口返回自动预填）。
4. 点击 **「保存」**，回到对话界面在模型选择器中切换使用。

## 配置参数

| 配置项 | 值 |
| --- | --- |
| **接口协议** | `Anthropic Messages` |
| **Base URL** | `https://api.anthropic.com` |
| **实际请求地址** | `https://api.anthropic.com/v1/messages` |
| **API Key 管理页** | [https://platform.claude.com/settings/keys](https://platform.claude.com/settings/keys) |

## 注意事项

- 若当前网络环境无法直连 `api.anthropic.com`，请在 [网络、代理与存储管理](../network-and-storage.md) 中配置代理后再点击验证。
- 如需通过第三方中转调用 Anthropic Messages 接口，请前往 [自定义服务与本地模型](./custom-and-local.md) 使用「其他兼容服务」。

返回 [模型接入指南](../providers.md)。
