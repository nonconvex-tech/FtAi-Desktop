export type ChatStreamVariant = "baseline" | "refined"

export type ChatStreamSceneId = "report-data" | "approval" | "question"

export const CHAT_STREAM_SCENES: { id: ChatStreamSceneId; label: string; desc: string }[] = [
  { id: "report-data", label: "研报表格 · 代码 · 产出与摘要", desc: "完整展示 Markdown 表格、代码块、轨迹详情卡、产物/改动卡与右上摘要浮卡" },
  { id: "approval", label: "工具审批与报告卡", desc: "对比底部悬浮审批卡（含拆分主按钮、命令面板）与正文内嵌报告卡" },
  { id: "question", label: "多题提问交互卡", desc: "对比提问选项高亮态、手写输入行、步骤切换与全胶囊操作栏" },
]
