# @ftai/plugin-sources

对话来源：在聊天区的摘要卡片里列出这次对话用到了什么，「查看全部」在右栏打开完整列表。范围与产品约束见 `docs/features/chat-sources.md`。

只有界面一半，没有后端：来源从应用已有的会话消息算出（内部 SDK 的 `useSessionActivity`），不写会话、不发请求，历史与实时同一来源。宿主一半读不到空闲后已从内存卸下的会话，所以不放在宿主。

- `src/client/sources.ts`：把会话活动算成来源的纯函数，判定规则都在这里。
- `src/client/react/Views.tsx`：卡片区块与完整列表。
