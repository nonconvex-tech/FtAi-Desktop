import type { Meta, StoryObj } from "@storybook/react-vite"
import { useState } from "react"
import { Page, Section } from "../docs/kit"
import { cn } from "../lib/cn"
import { SliceCompare, type SliceCandidate } from "./SliceCompare"
import { ChatMockWindow } from "./chat/ChatMockWindow"
import { CHAT_SLICE_SCENES, type ChatSliceSceneId } from "./chat/types"

const meta = { title: "样板页/03 · 大框架与侧栏升级（方案 C+）" } satisfies Meta
export default meta
type Story = StoryObj<typeof meta>

const CHECKPOINTS = [
  "100% 沿用原版零色偏纯中性色板，拒绝发蓝脏灰：浅色 #f9f9f9 极净底板 + #ffffff 独立四圆角纯白画布；深色 #0a0a0a 纯黑底板 + #121212 (oklch 0.185) 深邃主画布 + #1f1f1f 输入卡（彻底修复原版 macOS 外框亮于内容区的问题）",
  "100% 沿用原版极简透明 scrim 按钮与 14px 疏朗呼吸感：去掉白底带影选中方块、去掉侧栏树状竖线、去掉多余切割横线与行尾时间小字，所有入口与会话行保持舒展大气、融于底面",
  "结构大减法（方案 C+ 核心）：取消 52px Icon Rail，将「新对话 / 插件 / 已安排 / 自选 / 更多」同构竖排在单侧栏顶部，底部无横线极简收口「账号 + 设备 + 设置」；保留 44px 全宽顶栏，切入插件页时侧栏稳定常驻不跳变",
  "保留原版 24px 大圆角无框空气感输入框，新对话空态将品牌标、标题与输入框自然居中聚合，视觉重心一体大气",
]

/**
 * 样板页 03 · 方案 C+（单侧栏竖排导航 + 保留全宽顶栏 + 独立四圆角主画布）高保真对比工作台：
 * - 支持「新对话空态 / 活跃对话与摘要 / 切到插件页 / 切到设置子栏 / 侧栏收起 + 右栏分屏 / 待审批与需要处理」6 个真实场景；
 * - 窗口内按钮均可真实点击交互（点左侧「新对话 / 插件 / 更多 / 设置」、点顶栏收放侧栏、点项目展开折叠、悬停会话行看微操作）。
 */
export function ChatSliceBench() {
  const [scene, setScene] = useState<ChatSliceSceneId>("new-chat")

  const baseline: SliceCandidate = {
    id: "baseline",
    label: "现状基准（真机实测还原）",
    note: "52px Icon Rail + 280px 侧栏与主区共用同一圆角卡 + 深色外框(#242424)亮于主区(#121212) + 切插件页侧栏消失 + 空态输入框沉底",
    render: () => <ChatMockWindow variant="baseline" scene={scene} onSelectScene={setScene} />,
  }

  const candidates: SliceCandidate[] = [
    {
      id: "plan-c-plus",
      label: "方案 C+ · 单侧栏极简纯中性版",
      note: "沿用原版纯中性色板(#f9f9f9/#ffffff 与 #0a0a0a/#121212)与透明 scrim 按钮；去 Rail 竖排一级入口 + 保留全宽顶栏 + 独立四圆角画布 + 空态居中",
      render: () => <ChatMockWindow variant="plan-c-plus" scene={scene} onSelectScene={setScene} />,
    },
  ]

  const sceneSwitcher = (
    <div
      className="inline-flex flex-wrap items-center gap-1 rounded-md border border-border bg-background p-0.5 text-caption"
      role="tablist"
      aria-label="大框架与侧栏场景切换"
    >
      {CHAT_SLICE_SCENES.map((item) => (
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
      title="03 · 大框架、侧栏与主对话（方案 C+ 高保真）"
      goal="按「单侧栏竖排一级入口 + 保留全宽顶栏 + 右侧独立四圆角纯白画布」重构应用大框架。既可通过上方 6 个场景切换，也可以直接在窗口内点击左侧「新对话 / 插件 / 更多 / 设置」、顶栏收起侧栏与项目分组真实交互。"
      baseline={baseline}
      candidates={candidates}
      checkpoints={CHECKPOINTS}
      toolbarExtra={sceneSwitcher}
      framePadding={false}
      defaultViewMode="single"
    />
  )
}

export const 大框架与侧栏方案对比: Story = {
  render: () => (
    <Page
      title="样板页 03 · 大框架、侧栏与主对话（方案 C+）"
      lead="去掉左侧双栏套娃，保留全宽顶栏与无框空气感输入框，用极简两层结构重塑桌面端第一印象。"
    >
      <Section title="现状基准 vs 方案 C+">
        <ChatSliceBench />
      </Section>
    </Page>
  ),
}
