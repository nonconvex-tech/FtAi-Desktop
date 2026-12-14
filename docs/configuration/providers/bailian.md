---
description: 在 FtAi Desktop 中配置阿里云百炼（Alibaba Cloud Model Studio / DashScope），涵盖按量 API、Token Plan 与 Coding Plan 的中国大陆与国际站接入教程。
---

# 配置阿里云百炼

**阿里云百炼（Alibaba Cloud Model Studio / DashScope）** 提供通义千问（Qwen）及平台托管的多款主流模型。FtAi Desktop 在同一「阿里云百炼」品牌入口下同时支持 **按量 API**、**Token Plan**（个人版 / 团队版）与 **Coding Plan**，均区分中国大陆与国际站，且同时附带 OpenAI 兼容与 Anthropic 兼容端点。

> [!WARNING]
> **阿里云百炼的三套计费体系（按量 API / Token Plan / Coding Plan）以及中国大陆站与国际站的 API Key 均互不通用。** 特别是 Token Plan / Coding Plan 使用套餐专属页面生成的密钥（通常以 `sk-sp-` 开头），切勿将普通按量密钥（`sk-` 开头）填到套餐端点，或将套餐密钥填到按量端点，否则会直接报 `401`。

## 配置步骤

### 1. 注册并开通阿里云百炼

- **中国大陆站**：前往 [阿里云百炼控制台](https://bailian.console.aliyun.com/) 登录阿里云账号并开通服务。
- **国际站**：前往 [Alibaba Cloud Model Studio](https://modelstudio.console.alibabacloud.com/) 登录国际账号并开通服务。

### 2. 开通按量计费或订阅套餐

根据你的使用方式完成准备：

- **按量 API**：开通百炼模型调用服务并确保账户具备可用余额或免费试用额度。
- **Token Plan / Coding Plan**：在百炼控制台的「我的订阅」/ 套餐页面开通对应套餐（个人版、团队版或 Coding Plan）。

### 3. 获取对应方案的 API Key

- **按量 API**：在控制台「API-KEY 管理」页面创建通用 API Key。
- **Token Plan / Coding Plan**：进入对应套餐的订阅详情页获取该套餐**专属 API Key**（勿与通用 API Key 混淆）。

### 4. 在 FtAi Desktop 中接入

1. 打开 **「设置 → 模型」**，在「云端模型服务」中点击 **「阿里云百炼」**。
2. 在「连接信息」卡片顶部选择匹配的选项：
   - **接入方式**：选择 `按量 API`、`Token Plan` 或 `Coding Plan`。
   - **服务区域**：选择 `中国大陆` 或 `国际`（中文界面默认选中中国大陆，英文界面默认选中国际）。
3. 核对下方实时预览的 **「请求地址」**，粘贴对应的 API Key。
4. 点击 **「验证并获取模型」**，勾选所需模型并点击 **「保存」**。

> [!TIP]
> 如果你同时拥有按量 API 与 Token Plan / Coding Plan，完成一个接入后，可以再次点击目录中的「阿里云百炼」继续接入其他方案，它们会作为独立的提供方并存。

## 配置参数

| 接入方式与区域 | OpenAI 兼容请求地址（默认） | Anthropic 兼容请求地址 |
| --- | --- | --- |
| **按量 API（中国大陆）** | `https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions` | `https://dashscope.aliyuncs.com/apps/anthropic/v1/messages` |
| **按量 API（国际）** | `https://dashscope-intl.aliyuncs.com/compatible-mode/v1/chat/completions` | `https://dashscope-intl.aliyuncs.com/apps/anthropic/v1/messages` |
| **Token Plan（中国大陆 / 北京）** | `https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1/chat/completions` | `https://token-plan.cn-beijing.maas.aliyuncs.com/apps/anthropic/v1/messages` |
| **Token Plan（国际 / 新加坡）** | `https://token-plan.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1/chat/completions` | `https://token-plan.ap-southeast-1.maas.aliyuncs.com/apps/anthropic/v1/messages` |
| **Coding Plan（中国大陆）** | `https://coding.dashscope.aliyuncs.com/v1/chat/completions` | `https://coding.dashscope.aliyuncs.com/apps/anthropic/v1/messages` |
| **Coding Plan（国际）** | `https://coding-intl.dashscope.aliyuncs.com/v1/chat/completions` | `https://coding-intl.dashscope.aliyuncs.com/apps/anthropic/v1/messages` |

## 注意事项

- 如需为某个模型切换为 Anthropic 兼容协议，可在该模型的展开参数里将「协议」改为 `Anthropic Messages`。
- 若验证报 `401`，请优先核对所选「接入方式」「服务区域」与 API Key 来源是否完全一致。

返回 [模型接入指南](../providers.md)。
