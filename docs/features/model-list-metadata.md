# 模型列表的标识、说明与能力

网关模型接口（如 `GET /api/v1/llm/models`）下发模型元数据，桌面端刷新模型清单即可生效，无需发版。实现位于 `apps/rust-host/plugins/ftai-account/src/{ftai_api,models}.rs`、`ModelProfile.tsx` 与 `ComposerToolbar.tsx`。

## 字段与展示规则

| 字段 | 取值与边界 | 缺失时行为 |
|---|---|---|
| `tags` | 固定枚举数组：`recommended`、`expensive`、`not_recommended`（推荐与不推荐互斥）；忽略未知值 | 不显示标识 |
| `description_zh` / `description_en` | 一句话说明（中英文同时有或同时无，单语上限 255 字符） | 不显示说明 |
| `supports_image_input` | 布尔值 | 不显示多模态标，图片照常发送给模型 |
| `context_length` | 上下文窗口长度 | 不显示，请求按默认估算 |

## 产品不变量

- **标识仅作提示**：不拦截选择、不弹确认、不影响排序（FTAI 通道维持原有服务端倒序）；「不推荐」使用灰色而非红色。
- **菜单与资料卡**：有模型带标识时菜单宽 `320px`（`w-80`），否则 `240px`（`w-60`）；鼠标悬停 `400ms` 或键盘聚焦行时立刻展示资料卡，随语言即时切换无需重拉。
- **多模态与图片占位**：`supports_image_input === false` 时，带图片的消息照常允许发送并保存在会话日志中，但发给该模型的请求将图片转为文字占位，界面不额外提示；换回支持图片的模型时历史图片照常发送。
- **不污染上下文与契约**：标识与说明不进入模型上下文、不写会话日志、不扩展公开 SDK 的 `ModelSpec`；第三方 BYOK 模型不展示网关标签，其图片能力由模型配置开关决定（见 [model-providers-byok.md](model-providers-byok.md)）。手机端不展示模型元数据卡片。
