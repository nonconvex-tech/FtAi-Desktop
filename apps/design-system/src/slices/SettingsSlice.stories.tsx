import type { Meta, StoryObj } from "@storybook/react-vite"
import { useState } from "react"
import { Button } from "../components/Button"
import { SegmentedControl } from "../components/SegmentedControl"
import { Switch } from "../components/Switch"
import { Page, Section } from "../docs/kit"
import { SliceCompare, type SliceCandidate } from "./SliceCompare"

const meta = { title: "样板页/01 · 设置页" } satisfies Meta
export default meta
type Story = StoryObj<typeof meta>

/** 现状基准占位：展示待竖切前的核心结构与已知痛点，后续替换为真实开发版基线截图或现状组件还原 */
function SettingsBaselineSlot() {
  const [mode, setMode] = useState("system")
  const [autoUpdate, setAutoUpdate] = useState(true)

  return (
    <div className="flex flex-col gap-4">
      <div className="rounded-md border border-dashed border-border-strong bg-surface px-3.5 py-2.5 text-small text-muted-foreground">
        待接入真实开发版基线截图（浅色 / 深色）。下方列出本页最典型的「设置行」结构，用于对照排版密度与层级问题：
      </div>

      <div className="flex flex-col gap-1">
        <div className="text-subtitle font-semibold text-foreground">常规</div>
        <p className="text-small text-muted-foreground">外观、语言与应用基础行为</p>
      </div>

      <div className="divide-y divide-border-subtle rounded-lg border border-border bg-card">
        <div className="flex items-center justify-between gap-4 px-4 py-3.5">
          <div className="flex flex-col gap-1">
            <span className="text-body font-medium text-foreground">明暗模式</span>
            <span className="text-small text-muted-foreground">选择浅色、深色或跟随系统外观</span>
          </div>
          <SegmentedControl
            size="sm"
            value={mode}
            onValueChange={setMode}
            options={[
              { value: "system", label: "跟随系统" },
              { value: "light", label: "浅色" },
              { value: "dark", label: "深色" },
            ]}
          />
        </div>

        <div className="flex items-center justify-between gap-4 px-4 py-3.5">
          <div className="flex flex-col gap-1">
            <span className="text-body font-medium text-foreground">自动检查更新</span>
            <span className="text-small text-muted-foreground">发现新版本时在后台静默下载并在下次启动时生效</span>
          </div>
          <Switch checked={autoUpdate} onChange={(e) => setAutoUpdate(e.target.checked)} aria-label="自动检查更新" />
        </div>

        <div className="flex items-center justify-between gap-4 px-4 py-3.5">
          <div className="flex flex-col gap-1">
            <span className="text-body font-medium text-foreground">本地数据目录</span>
            <span className="text-small text-muted-foreground">存放会话历史、缓存与扩展配置</span>
          </div>
          <Button variant="secondary" size="sm">
            打开目录
          </Button>
        </div>
      </div>
    </div>
  )
}

/** 竖切候选槽位：下一步进入「01 · 设置页」设计阶段后，在这里放入 2 套不同密度的成套候选稿供整屏比选 */
function SettingsCandidatePlaceholder() {
  return (
    <div className="flex h-full min-h-[300px] flex-col items-start justify-center gap-3 rounded-lg border border-dashed border-primary/40 bg-primary-subtle/40 p-6">
      <span className="rounded-xs bg-primary-subtle px-2 py-0.5 text-caption font-medium text-link">下一步工作</span>
      <h4 className="text-subtitle font-semibold text-foreground">等待「01 · 设置页」竖切候选稿</h4>
      <p className="max-w-[460px] text-small text-muted-foreground">
        这里将放入成套调优的设置页候选方案（同时联动页头、分组、标题/说明紧凑行高、右侧控件字号与交互反馈），并排对照左侧真实基线，确认整屏观感后再仅迁移设置页，不触碰其他页面。
      </p>
      <ul className="flex flex-col gap-1 text-caption text-muted-foreground">
        <li>· 候选 A：紧凑桌面密度（偏 macOS 原生设置感）</li>
        <li>· 候选 B：舒展卡片密度（偏现代 SaaS 呼吸感）</li>
      </ul>
    </div>
  )
}

export const SETTINGS_SLICE_DATA: {
  title: string
  goal: string
  baseline: SliceCandidate
  candidates: SliceCandidate[]
  checkpoints: string[]
} = {
  title: "01 · 设置页（常规 / 模型 / 网络 / 快捷键）",
  goal: "作为视觉升级第一刀：用结构最规整的设置页把中文桌面排版密度、界面紧凑行高、设置行组合层级（标题 > 控件 > 说明）和控件反馈手感一次跑通。",
  baseline: {
    id: "baseline",
    label: "现状基准（基线 f1240a1）",
    note: "待补入真实开发版截图",
    render: () => <SettingsBaselineSlot />,
  },
  candidates: [
    {
      id: "candidate-draft",
      label: "候选稿槽位（待出稿）",
      note: "整行联动调优，不孤立换类名",
      render: () => <SettingsCandidatePlaceholder />,
    },
  ],
  checkpoints: [
    "标题、右侧控件、辅助说明三者字号与字重层级清晰，绝不出现控件字比行标题大",
    "单行标题与短说明采用紧凑界面行高，整行上下留白克制不松散",
    "分组标题、卡片边界与行分隔线在浅色、深色下层次分明",
    "按钮、开关、分段控件具备干脆的按压与切换反馈，弹层触发器不抖动",
  ],
}

export const 设置页对照: Story = {
  render: () => (
    <Page
      title="样板页 01 · 设置页"
      lead="先在真实语境里把这一页调到一眼觉得简洁、现代，再只把改动落进设置页；沉淀出的页头、分组、设置行组合规格将直接复用到后续页面。"
    >
      <Section title="现状 vs 候选对照">
        <SliceCompare {...SETTINGS_SLICE_DATA} />
      </Section>
    </Page>
  ),
}
