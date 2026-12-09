import type { Meta, StoryObj } from "@storybook/react-vite"
import { useState } from "react"
import { Page, Section } from "../docs/kit"
import { cn } from "../lib/cn"
import { SliceCompare, type SliceCandidate } from "./SliceCompare"
import { WatchlistMockWindow } from "./watchlist/WatchlistMockWindow"
import { WATCHLIST_SLICE_SCENES, type WatchlistSliceSceneId } from "./watchlist/types"

const meta = { title: "样板页/04 · 金融自选视图精修" } satisfies Meta
export default meta
type Story = StoryObj<typeof meta>

const CHECKPOINTS = [
  "顶栏与工具层减重：搜索框升级全胶囊软凹槽（对齐 03c 地址栏），5 个布局预设收拢进轻量微轨，分组条、市场子页与同步状态触发器统一全胶囊化，顶部三条平行线降为 5.5%/6% 极轻发丝线",
  "高密度行情表去重线与中性选中态：表头列分隔线由粗重 2px 收精至 1px 轻发丝线，选中行去掉冷蓝 tint 回归纯中性不透明底 + 左侧微标，新增极轻悬停行扫读引导，同时完整保留 A 股红涨绿跌与涨跌幅悬停三档热力色",
  "分栏槽与底部拖拽手柄去方角：2px 硬轨道线收精至 1px，0px 矩形收起按钮升级为精巧胶囊微柄（不缩小拖拽命中热区）",
  "个股详情与盘口资料栏升级：底部 OptionBar 去掉淡蓝方框改纯中性悬浮微轨；加自选按钮升级全胶囊拆分按钮（对齐 03b/03c）；QuoteHeader 舒展内边距；五档盘口增设极克制买卖量能微条，柱图补 3px 微圆角",
  "市场热力色块与对话行情卡收口：行业热力色块微润至 10px 圆角配双环选中态与更清字重层级；对话内 StockCard 对齐 03b 14px 纯白/深石墨卡片与全胶囊周期分段，小窗盯盘同步去重线",
]

export function WatchlistSliceBench() {
  const [scene, setScene] = useState<WatchlistSliceSceneId>("primary-split")

  const baseline: SliceCandidate = {
    id: "baseline",
    label: "现状基准（03 壳层 + 现行自选）",
    note: "2px 粗列竖线 · 冷蓝选中行 · 无悬停引导 · 6px 方角搜索/选项条 · 0px 分栏块 · 旧版方角 StockCard",
    render: () => <WatchlistMockWindow variant="baseline" scene={scene} onSelectScene={setScene} />,
  }

  const candidates: SliceCandidate[] = [
    {
      id: "refined",
      label: "04 · 金融终端现代精修版",
      note: "1px 轻发丝表头与纯中性选中/悬停 · 全胶囊工具层与拆分按钮 · 盘口量能微条 · 10px 热力色块 · 14px StockCard",
      render: () => <WatchlistMockWindow variant="refined" scene={scene} onSelectScene={setScene} />,
    },
  ]

  const sceneSwitcher = (
    <div
      className="inline-flex flex-wrap items-center gap-1 rounded-md border border-border bg-background p-0.5 text-caption"
      role="tablist"
      aria-label="金融自选场景切换"
    >
      {WATCHLIST_SLICE_SCENES.map((item) => (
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
      title="04 · 金融自选视图（主分栏 · 个股详情盘口 · 市场热力 · 小窗与对话卡）"
      goal="在不牺牲行情终端高密度扫读效率与 A 股红涨绿跌语义的前提下，将自选主分栏、个股详情与盘口、市场行业热力、盯盘小窗及对话行情卡统一收口至纯中性现代视觉语言。窗口内支持点击切股、悬停涨跌幅列触发热力、点击搜索框/同步状态查看浮层、以及直接点顶栏切换自选/市场/个股。"
      baseline={baseline}
      candidates={candidates}
      checkpoints={CHECKPOINTS}
      toolbarExtra={sceneSwitcher}
      framePadding={false}
      defaultViewMode="single"
    />
  )
}

export const 金融自选视图方案对比: Story = {
  render: () => (
    <Page
      title="样板页 04 · 金融自选视图"
      lead="保留金融终端高密度信息与 A 股红涨绿跌语义，消除粗硬竖线、冷蓝旧选中态与方角控件断层。"
    >
      <Section title="现状基准 vs 04 精修版">
        <WatchlistSliceBench />
      </Section>
    </Page>
  ),
}
