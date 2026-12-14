---
description: 在 FtAi Desktop 中配置腾讯云大模型服务，涵盖腾讯云 Token Plan（个人版与企业版）、Coding Plan 与 TokenHub 按量 API 的接入教程。
---

# 配置腾讯云

FtAi Desktop 的 **腾讯云** 品牌入口整合了 **Token Plan**（个人版与企业版）、**Coding Plan** 与 **TokenHub** 按量 API，可接入腾讯混元及平台托管的主流大模型。

> [!WARNING]
> **Token Plan、Coding Plan 与 TokenHub 按量 API 的密钥相互独立，国内站（广州）与国际站（新加坡）也不互通。** 请在已开通服务的对应页面生成并复制匹配的 API Key。

## 配置步骤

### 1. 登录腾讯云控制台并开通服务

- **中国大陆站**：前往 [腾讯云大模型服务平台（LKEAP / TokenHub）](https://console.cloud.tencent.com/lkeap/api) 登录账号，按需开通 Token Plan、Coding Plan 或按量 TokenHub。
- **国际站**：前往 [Tencent Cloud International Console](https://console.tencentcloud.com/) 开通国际站 Token Plan 或 TokenHub 服务。

### 2. 获取对应方案的 API Key

- **Token Plan**：前往已购买的 Token Plan 套餐管理页（个人版通用 / Hy Token Plan、企业版轻享 / 专业套餐）获取套餐 API Key。
- **Coding Plan**：前往腾讯云 Coding Plan 专属页面创建套餐 API Key（不与普通按量密钥互通）。
- **TokenHub**：在 LKEAP / TokenHub 控制台的「API 密钥管理」页面创建按量 API Key。

### 3. 在 FtAi Desktop 中接入

1. 打开 **「设置 → 模型」**，在「云端模型服务」中点击 **「腾讯云」**。
2. 在「连接信息」卡片顶部选择匹配的选项：
   - **接入方式**：选择 `Token Plan`、`Coding Plan` 或 `TokenHub`。
   - **服务区域**：`Token Plan` 与 `TokenHub` 支持切换 `中国大陆`（广州）与 `国际`（新加坡）；`Coding Plan` 为中国大陆单地域，选择时会自动隐藏区域选项。
3. 核对下方实时预览的 **「请求地址」**，粘贴对应 API Key。
4. 点击 **「验证并获取模型」**，勾选当前套餐或账号可用的模型并点击 **「保存」**。

## 配置参数

| 接入方式与区域 | OpenAI 兼容请求地址（默认） | Anthropic 兼容请求地址 |
| --- | --- | --- |
| **Token Plan（中国大陆 / 广州）** | `https://api.lkeap.cloud.tencent.com/plan/v3/chat/completions` | — |
| **Token Plan（国际 / 新加坡）** | `https://tokenhub-intl.tencentcloudmaas.com/plan/v3/chat/completions` | — |
| **Coding Plan** | `https://api.lkeap.cloud.tencent.com/coding/v3/chat/completions` | `https://api.lkeap.cloud.tencent.com/coding/anthropic/v1/messages` |
| **TokenHub（中国大陆 / 广州）** | `https://api.lkeap.cloud.tencent.com/v1/chat/completions` | — |
| **TokenHub（国际 / 新加坡）** | `https://tokenhub-intl.tencentcloudmaas.com/v1/chat/completions` | — |

## 注意事项

- 腾讯云 Token Plan 的多个子套餐（个人版通用、Hy 个人版、企业版轻享、企业版专业）按地域共用同一接入点，粘贴你的套餐 API Key 后点击「验证并获取模型」即可拉取对应套餐包含的模型清单。
- 在「腾讯云 Coding Plan」中，如需让某个模型走 Anthropic 兼容协议，可在该模型的展开参数里将「协议」切换为 `Anthropic Messages`。

返回 [模型接入指南](../providers.md)。
