import type { Meta, StoryObj } from "@storybook/react-vite"
import { useState } from "react"
import { Page, Section } from "../docs/kit"
import { cn } from "../lib/cn"
import { SliceCompare, type SliceCandidate } from "./SliceCompare"
import { ChatStreamMockWindow } from "./chat-stream/ChatStreamMockWindow"
import { CHAT_STREAM_SCENES, type ChatStreamSceneId } from "./chat-stream/types"

const meta = { title: "样板页/03b · 对话流内容区精修" } satisfies Meta
export default meta
type Story = StoryObj<typeof meta>

const CHECKPOINTS = [
  "Markdown 表格与代码块：圆角从 8px 收顺至 12px；表格去掉竖向全封闭网格线与斑马纹，改横向 6% 发丝线 + 极轻表头 + tabular-nums 等宽右对齐数字；代码块顶栏降噪融入卡面，复制按钮全胶囊化",
  "产出卡 / 本轮改动卡 / 报告卡统一家族：圆角 14px，浅色纯白 + 9.5% 清晰发丝框，深色统一抬升至 #1f1f1f + 10% 描边（修复深色下沉入 #121212 背景的问题），统一 34×34 轻底图标底座、全胶囊按钮与紧凑分节报告卡头",
  "执行轨迹详情卡：圆角收顺至 10px，浅色垫极轻中性底 #fafafa（深色 #181818），让终端命令/工具参数自然退后正文半层不抢视线",
  "审批卡与提问交互卡：外壳升级为与下方 24px 输入框同族的 20px 柔和悬浮卡；提问选项去掉生硬 1px 黑实框改为柔和中性选区；底部操作统一 30px 全胶囊按钮（含一体化全胶囊拆分审批按钮）",
  "右上摘要浮卡：纯白/深石墨浮层配合 1px 微轮廓与 6% 分区发丝线，条目字阶收紧至 13px / 30px 行高，更轻盈耐看",
]

export function ChatStreamSliceBench() {
  const [scene, setScene] = useState<ChatStreamSceneId>("report-data")

  const baseline: SliceCandidate = {
    id: "baseline",
    label: "现状基准（03 壳层 + 现行对话流）",
    note: "8px 表格全竖线+灰头+斑马纹 · 产出/改动/报告三卡割裂且深色融底 · 交互卡硬黑框+小方角拆分按钮",
    render: () => <ChatStreamMockWindow variant="baseline" scene={scene} />,
  }

  const candidates: SliceCandidate[] = [
    {
      id: "refined",
      label: "03b · 纯中性现代精修版",
      note: "12px 研报级去竖线表格与降噪代码块 · 统一 14px 产出/改动/报告卡 · 20px 同族悬浮交互卡与全胶囊动作",
      render: () => <ChatStreamMockWindow variant="refined" scene={scene} />,
    },
  ]

  const sceneSwitcher = (
    <div
      className="inline-flex flex-wrap items-center gap-1 rounded-md border border-border bg-background p-0.5 text-caption"
      role="tablist"
      aria-label="对话流场景切换"
    >
      {CHAT_STREAM_SCENES.map((item) => (
        <button
          key={item.id}
          type="button"
          role="tab"
          aria-selected={scene === item.id}
          onClick={() => setScene(item.id)}
          className={cn(
            "rounded-xs px-2.5 py-1 font-medium focus-ring",
            scene === item.id ? "bg-selected text-foreground" : "text-muted-foreground hover:bg-hover hover:text-foreground",
          )}
        >
          {item.label}
        </button>
      ))}
    </div>
  )

  return (
    <SliceCompare
      title="03b · 对话流内容区（表格 · 代码 · 产出 · 交互卡）"
      goal="在已定稿的 03 单侧栏纯中性壳层内，升级多轮对话正文里的五类核心信息承载模块。支持在「研报表格与产出 / 工具审批与报告卡 / 多题提问交互卡」三个真实场景间切换，并与浅/深色主题原地瞬切对照。"
      baseline={baseline}
      candidates={candidates}
      checkpoints={CHECKPOINTS}
      toolbarExtra={sceneSwitcher}
      framePadding={false}
      defaultViewMode="single"
    />
  )
}

export const 对话流内容区方案对比: Story = {
  render: () => (
    <Page
      title="样板页 03b · 对话流内容区"
      lead="不改动已验证克制的正文气泡与轨迹节奏，集中把表格、代码块、产出卡、审批/提问卡与摘要浮卡对齐纯中性现代体系。"
    >
      <Section title="现状基准 vs 03b 精修版">
        <ChatStreamSliceBench />
      </Section>
    </Page>
  ),
}
