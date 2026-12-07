export type ChatSliceVariant = "baseline" | "plan-c-plus"

export type ChatSliceSceneId =
  | "new-chat"
  | "active-chat"
  | "plugins"
  | "settings"
  | "split-collapsed"
  | "approval-attention"

export const CHAT_SLICE_SCENES: { id: ChatSliceSceneId; label: string }[] = [
  { id: "new-chat", label: "新对话空态" },
  { id: "active-chat", label: "活跃对话与摘要" },
  { id: "plugins", label: "切到插件页" },
  { id: "settings", label: "切到设置子栏" },
  { id: "split-collapsed", label: "侧栏收起 + 右栏分屏" },
  { id: "approval-attention", label: "待审批与需要处理" },
]
