---
description: 在 FtAi Desktop 中配置 MiniMax 开放平台 API（中国大陆与国际站），支持 OpenAI 兼容与 Anthropic 兼容协议。
---

# 配置 MiniMax

FtAi Desktop 的 **MiniMax** 预设支持中国大陆站（`minimaxi.com`）与国际站（`minimax.io`），且同时内置 OpenAI 兼容与 Anthropic 兼容两个端点。

> [!WARNING]
> 中国大陆站与国际站的账户及 API Key 严格隔离，请确保所选「服务区域」与创建密钥的平台一致。

## 配置步骤

### 1. 注册并登录 MiniMax 开放平台

- **中国大陆站**：前往 [MiniMax 开放平台（minimaxi.com）](https://platform.minimaxi.com/user-center/basic-information/interface-key) 注册并登录。
- **国际站**：前往 [MiniMax Platform（minimax.io）](https://platform.minimax.io/user-center/basic-information/interface-key) 注册并登录。

### 2. 充值额度或开通对应套餐

在控制台确认账户具备可用余额或已开通对应的调用方案。

### 3. 创建 API Key

在「账户信息 → 接口密钥」页面创建新的 API Key 并复制保存。

### 4. 在 FtAi Desktop 中接入

1. 打开 **「设置 → 模型」**，在「云端模型服务」中点击 **「MiniMax」**。
2. 在「连接信息」顶部选择 **「服务区域」**（`中国大陆` 或 `国际`），核对下方实时预览的 **「请求地址」**。
3. 粘贴 API Key，点击 **「验证并获取模型」**（若接口未返回目标模型，也可点击「添加模型」手动填写模型 ID）。
4. 勾选需要使用的 MiniMax 模型，点击 **「保存」**。

## 配置参数

| 服务区域 | OpenAI 兼容请求地址（默认） | Anthropic 兼容请求地址 |
| --- | --- | --- |
| **中国大陆** | `https://api.minimaxi.com/v1/chat/completions` | `https://api.minimaxi.com/anthropic/v1/messages` |
| **国际** | `https://api.minimax.io/v1/chat/completions` | `https://api.minimax.io/anthropic/v1/messages` |

## 注意事项

- 如需使用 MiniMax 的 Anthropic 兼容接口，可在对应模型的展开参数里将「协议」切换为 `Anthropic Messages`。
- 若所选模型不支持图片输入，请展开模型参数关闭「支持图片」。

返回 [模型接入指南](../providers.md)。
