import type { Meta, StoryObj } from "@storybook/react-vite"
import { IconLayoutGrid, IconLayoutList } from "@tabler/icons-react"
import { useState } from "react"
import { Page, Rule, Rules, Section, SpecRow, Stage } from "../docs/kit"
import { SegmentedControl, type SegmentedControlSize, type SegmentedOption } from "@ftai/design-system"

const meta = { title: "组件/分段控件 SegmentedControl" } satisfies Meta
export default meta
type Story = StoryObj<typeof meta>

type Period = "day" | "week" | "month"
const PERIODS: SegmentedOption<Period>[] = [
  { value: "day", label: "按日" },
  { value: "week", label: "按周" },
  { value: "month", label: "按月" },
]
const VIEWS: SegmentedOption[] = [
  { value: "list", label: "列表", icon: <IconLayoutList /> },
  { value: "grid", label: "网格", icon: <IconLayoutGrid /> },
]
const SIZES: { size: SegmentedControlSize; px: number; use: string }[] = [
  { size: "sm", px: 28, use: "标题栏、卡片头部" },
  { size: "md", px: 32, use: "默认：面板工具条、设置行" },
]

export const 规格: Story = {
  render: () => (
    <Page
      title="分段控件 SegmentedControl"
      lead="muted 底的轨道里放一块浮起的滑块，标出当前选项。选中后滑块滑到新位置，文字颜色瞬时切换。每段是原生单选框：方向键切换，Tab 只停在选中项。"
    >
      <Section title="尺寸" note="轨道内边距 2px，轨道圆角 8px、滑块 6px（同心）。与同一行的按钮取同一档高度。">
        <div className="rounded-lg border border-border bg-background px-6">
          {SIZES.map(({ size, px, use }) => (
            <SpecRow key={size} name={size} value={`${px}px`}>
              <SegmentedControl aria-label="统计周期" size={size} options={PERIODS} defaultValue="week" />
              <SegmentedControl aria-label="显示方式" size={size} options={VIEWS} defaultValue="list" />
              <span className="text-small text-faint-foreground">{use}</span>
            </SpecRow>
          ))}
        </div>
      </Section>

      <Section title="状态" note="未选项 hover 时文字变深，没有底色；滑块只在选中项下面。">
        <div className="rounded-lg border border-border bg-background px-6">
          <SpecRow name="默认" value="选中 foreground · 未选 muted-foreground">
            <SegmentedControl aria-label="统计周期" options={PERIODS} defaultValue="day" />
          </SpecRow>
          <SpecRow name="单项禁用">
            <SegmentedControl
              aria-label="统计周期"
              options={PERIODS.map((o) => (o.value === "month" ? { ...o, disabled: true } : o))}
              defaultValue="day"
            />
            <span className="text-small text-faint-foreground">方向键会跳过它</span>
          </SpecRow>
          <SpecRow name="整体禁用" value="opacity 40%">
            <SegmentedControl aria-label="统计周期" options={PERIODS} defaultValue="week" disabled />
          </SpecRow>
          <SpecRow name="撑满" value="各段等宽">
            <SegmentedControl
              aria-label="订单方向"
              options={[
                { value: "all", label: "全部" },
                { value: "buy", label: "买入" },
                { value: "sell", label: "卖出" },
              ]}
              defaultValue="all"
              className="flex w-72 [&>label]:flex-1"
            />
          </SpecRow>
        </div>
      </Section>

      <Section title="使用规则">
        <Rules>
          <Rule>2–5 个互斥选项、切换后当场生效时用它：显示方式、时间粒度、买卖方向。</Rule>
          <Rule>各段文字长度相近；放在窄栏里时撑满并让各段等宽。</Rule>
          <Rule kind="dont">不要用它切换整块内容区，那是标签页。</Rule>
          <Rule kind="dont">不要给未选段加 hover 底色，会和滑块混淆。</Rule>
        </Rules>
      </Section>
    </Page>
  ),
}

const SUMMARY: Record<Period, string> = {
  day: "近 30 个交易日 · 收益 +2.4%",
  week: "近 12 周 · 收益 +5.1%",
  month: "近 12 个月 · 收益 +11.8%",
}

function PeriodDemo() {
  const [period, setPeriod] = useState<Period>("week")
  return (
    <div className="flex flex-col items-center gap-3">
      <SegmentedControl aria-label="统计周期" options={PERIODS} value={period} onValueChange={setPeriod} />
      <p className="num text-small text-muted-foreground">{SUMMARY[period]}</p>
    </div>
  )
}

export const 交互: Story = {
  render: () => (
    <Page
      title="交互"
      lead="点选或用方向键切换，看滑块滑动。工具栏「动效 → 慢放 ×5」能看清滑块的位置与宽度是同一条曲线一起变的，而文字颜色没有等它。"
    >
      <Section title="切换统计周期" note="滑块 220ms · ease-move；文字颜色 0ms。Tab 进入后用 ← → 切换，到头会绕回。">
        <Stage className="justify-center py-12">
          <PeriodDemo />
        </Stage>
      </Section>

      <Section title="宽度不同的选项" note="滑块的宽度随选项变化，与位移同一时长、同一曲线。">
        <Stage className="justify-center py-12">
          <SegmentedControl
            aria-label="任务状态"
            options={[
              { value: "all", label: "全部" },
              { value: "running", label: "进行中" },
              { value: "done", label: "已完成" },
              { value: "archived", label: "已归档的任务" },
            ]}
            defaultValue="all"
          />
        </Stage>
      </Section>

      <Section title="动效参数">
        <div className="rounded-lg border border-border bg-background px-6">
          <SpecRow name="滑块位移与宽度" value="220ms · ease-move">
            <span className="text-small text-muted-foreground">transform + width；首次出现与窗口缩放时直接落位，不滑</span>
          </SpecRow>
          <SpecRow name="文字颜色" value="0ms">
            <span className="text-small text-muted-foreground">选中与 hover 都瞬时切换</span>
          </SpecRow>
          <SpecRow name="键盘外框" value="0ms">
            <span className="text-small text-muted-foreground">2px 强调色，画在单选框上，跟随当前段</span>
          </SpecRow>
        </div>
      </Section>
    </Page>
  ),
}
