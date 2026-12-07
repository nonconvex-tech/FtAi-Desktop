import type { Meta, StoryObj } from "@storybook/react-vite"
import { useState } from "react"
import { Page, Section } from "../docs/kit"
import { cn } from "../lib/cn"
import { SliceCompare, type SliceCandidate } from "./SliceCompare"
import { SubpagesMockWindow } from "./subpages/SubpagesMockWindow"
import { SUBPAGE_SLICE_TABS, type SubpageSliceTabId } from "./subpages/types"

const meta = { title: "样板页/02b · 能力中心、设备与功能页内页" } satisfies Meta
export default meta
type Story = StoryObj<typeof meta>

const CHECKPOINTS = [
  "详情页吸顶卡头瘦身提效：纵向内边距由 32–40px 精简至 18–20px，标题旁仅留版本与醒目「官方」认证胶囊，更新按钮统一采用与能力包列表同源的软蓝 IconCircleArrowUp 胶囊",
  "统一纯白发丝线 2 列基本信息网格（.cap-meta-grid）：同时取代插件详情页的裸露键值对、能力包与 MCP 详情页的松散卡片，消除裸横线版本历史与半透明灰底 README",
  "MCP 详情与编辑页控件全胶囊化：工具/资源/配置切换与表单/JSON 切换升级为全胶囊分段条；工具搜索改纯白描边；高级配置改为同卡平层 6% 发丝线折叠，彻底告别白卡套灰盒",
  "设备内页与功能页向导/弹层对齐：设备二级页返回入口收拢至标题上方左对齐（同设置二级页），Linux 服务器接入向导去灰盒改平层提示与卡底开关行；权限向导、诊断报告与群聊过滤弹层同步统一卡片与控件语言",
]

/**
 * 样板页 02b · 能力中心、设备与功能页内页纯白现代升级对照工作台：
 * - 覆盖插件详情、能力包详情、技能详情、MCP 详情、MCP 编辑、设备添加/服务器向导、功能页向导/诊断/群聊过滤弹层；
 * - 支持在「现状基准」与「纯白现代版」之间按 1:1 真实窗口结构原地瞬切或并排对比，同时支持浅/深色切换与页内真实交互。
 */
export function SubpagesSliceBench() {
  const [tab, setTab] = useState<SubpageSliceTabId>("ts-plugin-detail")

  const baseline: SliceCandidate = {
    id: "baseline",
    label: "现状基准（当前样式）",
    note: "厚重吸顶卡头 + 裸露元信息与版本横线 + 底部蓝线 Tab/方角分段 + 白卡内嵌灰盒 + 右上角返回按钮",
    render: () => <SubpagesMockWindow variant="baseline" tab={tab} onSelectTab={setTab} />,
  }

  const candidates: SliceCandidate[] = [
    {
      id: "pure-modern",
      label: "纯白现代版（与设置页/主视图统一）",
      note: "精炼吸顶卡头 + 统一 2 列纯白发丝线信息卡 + 全胶囊分段切换 + 平层折叠与卡底开关行 + 标题上方左对齐返回",
      render: () => <SubpagesMockWindow variant="pure-modern" tab={tab} onSelectTab={setTab} />,
    },
  ]

  const tabSwitcher = (
    <div
      className="inline-flex flex-wrap items-center gap-1 rounded-md border border-border bg-background p-0.5 text-caption"
      role="tablist"
      aria-label="内页场景切换"
    >
      {SUBPAGE_SLICE_TABS.map((item, idx) => (
        <span key={item.id} className="inline-flex items-center">
          {(idx === 5 || idx === 6) && <span className="mx-1 h-3.5 w-px bg-border" aria-hidden="true" />}
          <button
            type="button"
            role="tab"
            aria-selected={tab === item.id}
            onClick={() => setTab(item.id)}
            className={cn(
              "rounded-xs px-2.5 py-1 font-medium focus-ring",
              tab === item.id ? "bg-selected text-foreground" : "text-muted-foreground hover:bg-hover hover:text-foreground",
            )}
          >
            {item.label}
          </button>
        </span>
      ))}
    </div>
  )

  return (
    <SliceCompare
      title="02b · 能力中心、设备与功能页内页"
      goal="补齐能力中心（插件/能力包/技能/MCP 详情与编辑器）、设备（添加设备与 Linux 服务器接入向导）以及功能页（权限向导、环境诊断与过滤群聊弹层）的全部内页视觉语言，点击顶部页签或页内子态按钮即可逐项交互对比。"
      baseline={baseline}
      candidates={candidates}
      checkpoints={CHECKPOINTS}
      toolbarExtra={tabSwitcher}
      framePadding={false}
      defaultViewMode="single"
    />
  )
}

export const 内页与子视图整屏对照: Story = {
  render: () => (
    <Page
      title="样板页 02b · 能力中心、设备与功能页内页"
      lead="把「纯白现代版」从列表与总览页彻底延伸至全部详情页、表单页、引导向导与列表弹层，消除下钻后的视觉断层。"
    >
      <Section title="现状基准 vs 纯白现代版">
        <SubpagesSliceBench />
      </Section>
    </Page>
  ),
}
