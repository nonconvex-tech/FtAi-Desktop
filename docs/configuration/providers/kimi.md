---
description: 在 FtAi Desktop 中配置 Kimi（Moonshot AI）开放平台 API 与 Kimi Code 会员编程接口，涵盖中国大陆与国际站接入教程。
---

# 配置 Kimi

FtAi Desktop 的 **Kimi** 品牌入口整合了 **Moonshot 开放平台 API**（按量付费）与 **Kimi Code**（会员编程订阅接口），两种方案均区分中国大陆与国际站。

> [!WARNING]
> **开放平台 API 密钥与 Kimi Code 会员密钥互不通用，中国大陆站与国际站的密钥也严格隔离。** 请按实际开通的渠道选择匹配的「接入方式」与「服务区域」。

## 配置步骤

### 1. 注册账号并准备额度或会员

- **开放平台 API**：
  - 中国大陆站：登录 [Kimi 开放平台（moonshot.cn）](https://platform.moonshot.cn/console/api-keys) 并确认账户余额。
  - 国际站：登录 [Moonshot AI Platform（moonshot.ai）](https://platform.moonshot.ai/console/api-keys) 并确认账户余额。
- **Kimi Code**：前往 [Kimi Code 控制台](https://www.kimi.com/code/console) 开通会员并生成 Kimi Code 专用 API Key。

### 2. 创建并复制 API Key

在对应平台的 API Keys 页面创建新密钥并妥善保存。

### 3. 在 FtAi Desktop 中接入

1. 打开 **「设置 → 模型」**，在「云端模型服务」中点击 **「Kimi」**。
2. 在「连接信息」顶部选择：
   - **接入方式**：`开放平台 API` 或 `Kimi Code`。
   - **服务区域**：`中国大陆` 或 `国际`。
3. 核对下方实时预览的 **「请求地址」**，粘贴对应的 API Key。
4. 完成模型配置并保存：
   - **开放平台 API**：点击 **「验证并获取模型」**，勾选所需 Kimi 模型后点击 **「保存」**。
   - **Kimi Code**：预设已自动预填 `kimi-for-coding` 模型，粘贴 API Key 后可直接点击 **「保存」**。

## 配置参数

| 接入方式与区域 | 接口协议 | 实际请求地址 |
| --- | --- | --- |
| **开放平台 API（中国大陆）** | `Chat Completions` | `https://api.moonshot.cn/v1/chat/completions` |
| **开放平台 API（国际）** | `Chat Completions` | `https://api.moonshot.ai/v1/chat/completions` |
| **Kimi Code（中国大陆）** | `Chat Completions` | `https://api.kimi.com/coding/v1/chat/completions`（预填 `kimi-for-coding`） |
| **Kimi Code（国际）** | `Chat Completions` | `https://api.kimi.ai/coding/v1/chat/completions`（预填 `kimi-for-coding`） |

## 注意事项

- Kimi Code 面向第三方客户端统一使用固定模型 ID `kimi-for-coding`，无需手动更改模型 ID。
- 若验证开放平台或使用 Kimi Code 时报 `401`，请核对密钥是否选错了中国大陆 / 国际站或与开放平台密钥混用。

返回 [模型接入指南](../providers.md)。
