# 对话里的模型请求失败

一次模型请求失败时，对话流展示错误卡：首屏只给面向用户的本地化标题与说明，服务商原文收在可展开的「技术详情」中。

分类只在宿主执行一次（`apps/rust-host/crates/llm/src/provider_error.rs`），写进会话日志（`llm/retry` 与 `turn/end`）后由界面（`packages/client/app/src/client/lib/chat-error.ts`）纯粹按错误码映射本地化文案，实时流与历史重放表现一致。

## 错误分类与重试规则

先按 HTTP 状态码，再用服务商类别字段（OpenAI `error.code`/`type`、Anthropic `error.type`、Google `error.status`/`details`）细分；流开始后的错误按类别字段归类：

| 情况 | 错误码 | 卡片标题 | 自动重试 |
|---|---|---|---|
| 401、403 | `AUTH` | 登录状态已失效 | 否 |
| 402；429 且 `insufficient_quota`；Google 按天配额（`PerDay`）；Anthropic 余额不足（400） | `QUOTA` | 额度已用尽 | 否 |
| 429（其余） | `RATE_LIMIT` | 模型服务繁忙 | 是 |
| 400、413、422 上下文超限 | `CONTEXT_WINDOW_EXCEEDED` | 上下文空间不足（先自动压缩再请求） | 否 |
| 400、413、422（其余） | `INVALID_REQUEST` | 请求无法处理 | 否 |
| 408、504、522、524 | `TIMEOUT` | 请求等待超时 | 是 |
| 其余 5xx；流内未知服务端错 | `SERVER` | 服务暂时不可用 | 是 |
| 连接/流断开（如 `upstream_websocket_closed`） | `TRANSPORT` / `STREAM_CLOSED` | 连接中断 | 是 |
| 400/404/410 `model_not_found`、托管网关 503 无可用通道、宿主 `NO_ADAPTER`/`UNKNOWN_MODEL` | `MODEL_UNAVAILABLE` | 模型不可用 | 否 |
| 其他宿主/请求错误（空回复、拒绝、不支持、凭据缺失/失效、账号额度、图片转存、消息投影失败等） | `EMPTY_RESPONSE`、`REFUSED`、`UNSUPPORTED`、`MISSING_CREDENTIAL`、`INVALID_CREDENTIAL`、`ACCOUNT_QUOTA`、`IMAGE_OFFLOAD_REQUIRED`、`MESSAGE_PROJECTION_FAILED`、`PI_AI_ERROR` | 按 `chat-error.ts` `FAILURE_COPY` 映射或「回复未能完成」 | 否 |

## 产品不变量

- **只看主错误**：OpenRouter 优先解析 `error.metadata.raw`，忽略历史转路由失败的 `previous_errors`；界面不暴露其内部转发给哪家上游厂商。
- **400 永不自动重试**：即使错误正文附带上游 429 也不重试。
- **Google 429 区分周期**：按天配额（`PerDay`）归为 `QUOTA` 不重试；按分钟限流遵循 `RetryInfo.retryDelay`（超过 10 秒不再重试）。
- **脱敏与截断**：进入失败记录的服务商原文最多保留 **4,000 字**，常见凭据（`Authorization`、`api_key`、`sk-…`）一律替换为 `[redacted]`；完整响应体仅写入宿主 warn 日志、不上报。
- **卡片交互**：有 HTTP 状态时首屏显示状态行；FtAi 托管路由遇到额度用尽时附「查看额度」跳转账户页；「复制详情」包含路由名、HTTP 状态、错误码、重试次数与原文；历史记录按原错误码展示不回填。
