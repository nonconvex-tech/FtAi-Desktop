import type { Meta, StoryObj } from "@storybook/react-vite"
import { useState } from "react"
import { Page, Section } from "../docs/kit"
import { cn } from "../lib/cn"
import { SliceCompare, type SliceCandidate } from "./SliceCompare"
import { PluginsMockWindow } from "./plugins/PluginsMockWindow"
import { PLUGIN_SLICE_TABS, type PluginSliceTabId } from "./plugins/types"

const meta = { title: "样板页/02 · 插件、设备与功能页" } satisfies Meta
export default meta
type Story = StoryObj<typeof meta>

const CHECKPOINTS = [
  "严格沿用设置页确立的「纯白画布 #FFFFFF + 16px 白卡 + 9999px 全胶囊按钮/筛选 + 36×20 开关」视觉基因，深色统一为哑光石墨阶梯",
  "能力中心（插件/能力包/技能/MCP）：搜索栏去灰底改纯白描边、顶栏与筛选条全胶囊化、已安装插件告别裸横线并入白卡、市场分类统一为 2 列纯白网格卡",
  "设备页（DevicesPage）：消除白卡内嵌灰盒子（box-in-box）与 3–4 个灰方块徽标堆叠（chip soup），信息收拢为清晰次级元数据行，二级页返回入口置于标题上方",
  "消息助手等 FeaturePage：同步覆盖 22px/13px/13.5px 现代字阶与 12.5px 描边按钮，状态统计卡与设置页账户额度三等分样式一脉相承",
]

/**
 * 样板页 02 · 插件（能力包、技能、MCP）、设备与消息类功能页纯白现代升级对照工作台：
 * - 覆盖能力中心 4 个分区与 FeaturePage 3 个代表功能页；
 * - 支持在「现状基准」与「纯白现代版」之间按 1:1 真实窗口结构原地瞬切或并排对比，同时支持浅色/深色切换。
 */
export function PluginsSliceBench() {
  const [tab, setTab] = useState<PluginSliceTabId>("plugins")

  const baseline: SliceCandidate = {
    id: "baseline",
    label: "现状基准（当前样式）",
    note: "偏淡描边 + 44×24 大开关 + 灰底搜索框 + 裸横线/悬浮列表 + 灰块嵌套与标签堆叠",
    render: () => <PluginsMockWindow variant="baseline" tab={tab} onSelectTab={setTab} />,
  }

  const candidates: SliceCandidate[] = [
    {
      id: "pure-modern",
      label: "纯白现代版（与设置页统一）",
      note: "严格纯白画布 + 16px 卡片/2 列网格 + 全胶囊控件 + 36×20 开关 + 消除灰块嵌套与标签杂音",
      render: () => <PluginsMockWindow variant="pure-modern" tab={tab} onSelectTab={setTab} />,
    },
  ]

  const tabSwitcher = (
    <div className="inline-flex flex-wrap items-center gap-1 rounded-md border border-border bg-background p-0.5 text-caption" role="tablist" aria-label="插件与功能页切换">
      {PLUGIN_SLICE_TABS.map((item, idx) => (
        <span key={item.id} className="inline-flex items-center">
          {idx === 4 && <span className="mx-1 h-3.5 w-px bg-border" aria-hidden="true" />}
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
      title="02 · 插件（能力包、技能、MCP）、设备与功能页"
      goal="将设置页已定稿的「纯白现代版」视觉语言完整推广至能力中心四分区与 FeaturePage 功能页体系，点击顶部页签或窗口左侧 Rail 即可逐页对比浅/深色效果。"
      baseline={baseline}
      candidates={candidates}
      checkpoints={CHECKPOINTS}
      toolbarExtra={tabSwitcher}
      framePadding={false}
      defaultViewMode="single"
    />
  )
}

export const 插件与功能页整屏对照: Story = {
  render: () => (
    <Page
      title="样板页 02 · 插件、设备与功能页"
      lead="延续设置页「纯白现代版」全站视觉底线，统一能力中心与一方功能页的卡片层级、字阶比例与控件对比度。"
    >
      <Section title="现状基准 vs 纯白现代版">
        <PluginsSliceBench />
      </Section>
    </Page>
  ),
}
