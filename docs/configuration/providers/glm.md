---
description: 在 FtAi Desktop 中配置智谱 GLM（bigmodel.cn）与国际站 Z.AI（z.ai），涵盖开放平台按量 API 与 GLM Coding Plan 编程套餐接入教程。
---

# 配置智谱 GLM

FtAi Desktop 的 **智谱 GLM** 品牌入口同时覆盖中国大陆站 **智谱开放平台（bigmodel.cn）** 与国际站 **Z.AI（z.ai）**，支持 **开放平台 API**（按量付费）与 **Coding Plan**（个人/团队编程套餐）两种接入方式。

> [!WARNING]
> **GLM Coding Plan 专属密钥与开放平台通用按量密钥相互独立，中国大陆站（`bigmodel.cn`）与国际站（`z.ai`）的密钥也不互通。** 请确保「接入方式」「服务区域」与密钥出处一致。

## 配置步骤

### 1. 注册并登录平台

- **中国大陆站**：前往 [智谱开放平台](https://bigmodel.cn/) 注册并登录账号。
- **国际站**：前往 [Z.AI](https://z.ai/) 注册并登录账号。

### 2. 充值余额或开通 Coding Plan

- **开放平台 API**：在控制台确认已有可用余额或免费额度。
- **Coding Plan**：在控制台订阅个人或团队版 GLM Coding Plan。

### 3. 获取 API Key

- **中国大陆站**：前往 [API Keys 管理页](https://bigmodel.cn/usercenter/proj-mgmt/apikeys)（Coding Plan 用户请前往对应编程套餐页）创建并复制 API Key。
- **国际站**：前往 [Z.AI API Keys](https://z.ai/manage-apikey/apikey-list) 创建并复制 API Key。

### 4. 在 FtAi Desktop 中接入

1. 打开 **「设置 → 模型」**，在「云端模型服务」中点击 **「智谱 GLM」**。
2. 在「连接信息」顶部选择：
   - **接入方式**：`开放平台 API` 或 `Coding Plan`。
   - **服务区域**：`中国大陆`（bigmodel.cn）或 `国际`（z.ai）。
3. 核对下方实时预览的 **「请求地址」**，粘贴 API Key。
4. 点击 **「验证并获取模型」**，勾选所需 GLM 模型并点击 **「保存」**。

## 配置参数

| 接入方式与区域 | OpenAI 兼容请求地址（默认） | Anthropic 兼容请求地址 |
| --- | --- | --- |
| **开放平台 API（中国大陆）** | `https://open.bigmodel.cn/api/paas/v4/chat/completions` | — |
| **开放平台 API（国际 / Z.AI）** | `https://api.z.ai/api/paas/v4/chat/completions` | — |
| **Coding Plan（中国大陆）** | `https://open.bigmodel.cn/api/coding/paas/v4/chat/completions` | `https://open.bigmodel.cn/api/anthropic/v1/messages` |
| **Coding Plan（国际 / Z.AI）** | `https://api.z.ai/api/coding/paas/v4/chat/completions` | `https://api.z.ai/api/anthropic/v1/messages` |

## 注意事项

- Coding Plan 同时附带 Anthropic 兼容端点，如需为特定模型切换协议，可在模型参数展开区将「协议」设为 `Anthropic Messages`。
- 若所选模型不支持图片输入（非视觉版 GLM），请展开该模型参数关闭「支持图片」。

返回 [模型接入指南](../providers.md)。
