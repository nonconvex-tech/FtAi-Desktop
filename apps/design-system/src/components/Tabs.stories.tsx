import type { Meta, StoryObj } from "@storybook/react-vite"
import { IconChartPie, IconListDetails, IconReceipt } from "@tabler/icons-react"
import type { ReactNode } from "react"
import { Page, Rule, Rules, Section, SpecRow, Stage } from "../docs/kit"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@ftai/design-system"

const meta = { title: "组件/标签页 Tabs" } satisfies Meta
export default meta
type Story = StoryObj<typeof meta>

/** 标签后的计数：等宽数字，取三级文字色 */
function Count({ children }: { children: ReactNode }) {
  return <span className="num text-small font-normal text-faint-foreground">{children}</span>
}

function Placeholder({ children }: { children: ReactNode }) {
  return <div className="py-6 text-small text-muted-foreground">{children}</div>
}

export const 规格: Story = {
  render: () => (
    <Page
      title="标签页 Tabs"
      lead="同一对象的几个并列视图。底部一条 1px 分隔线，选中项下方 2px primary 指示条，切换时滑到新标签。未选文字取次级色，hover 出现浅色底。"
    >
      <Section title="结构" note="标签高 36px、文字 13px 中粗、左右内边距 12px；hover 底色只有上圆角，下边贴住分隔线。">
        <Stage className="block">
          <Tabs defaultValue="overview">
            <TabsList aria-label="账户视图">
              <TabsTrigger value="overview">概览</TabsTrigger>
              <TabsTrigger value="positions">持仓</TabsTrigger>
              <TabsTrigger value="trades">成交</TabsTrigger>
              <TabsTrigger value="orders" disabled>
                委托
              </TabsTrigger>
            </TabsList>
            <TabsContent value="overview">
              <Placeholder>总资产、当日盈亏与资产分布。</Placeholder>
            </TabsContent>
            <TabsContent value="positions">
              <Placeholder>当前持有的标的与浮动盈亏。</Placeholder>
            </TabsContent>
            <TabsContent value="trades">
              <Placeholder>今日成交明细。</Placeholder>
            </TabsContent>
          </Tabs>
        </Stage>
      </Section>

      <Section
        title="紧凑档 sm，放进顶栏"
        note="28px、12px 字、左右内边距 8px，给小窗顶栏、窄面板这类放不下默认档的地方，键盘与语义和默认档相同。顶栏自己有底边线时，TabsList 传 divider={false}：列表撑满顶栏高度，标签贴底，指示条压在顶栏的底边线上。"
      >
        <Stage className="justify-center py-8">
          <div className="w-[300px] overflow-hidden rounded-lg border border-border bg-card">
            <Tabs defaultValue="watch" size="sm">
              <div className="flex h-8 items-stretch gap-2 border-b border-border px-2">
                <TabsList aria-label="小窗视图" divider={false}>
                  <TabsTrigger value="watch">自选</TabsTrigger>
                  <TabsTrigger value="index">指数</TabsTrigger>
                </TabsList>
              </div>
              <TabsContent value="watch">
                <Placeholder>自选列表</Placeholder>
              </TabsContent>
              <TabsContent value="index">
                <Placeholder>指数列表</Placeholder>
              </TabsContent>
            </Tabs>
          </div>
        </Stage>
      </Section>

      <Section title="组成">
        <div className="rounded-lg border border-border bg-background px-6">
          <SpecRow name="选中" value="foreground + 2px primary 指示条">
            <span className="text-small text-muted-foreground">指示条压在 1px 分隔线上</span>
          </SpecRow>
          <SpecRow name="未选" value="muted-foreground">
            <span className="text-small text-muted-foreground">hover 时文字变深、出现 bg-hover，瞬时</span>
          </SpecRow>
          <SpecRow name="按下" value="bg-pressed">
            <span className="text-small text-muted-foreground">再深一档，瞬时</span>
          </SpecRow>
          <SpecRow name="禁用" value="opacity 40%">
            <span className="text-small text-muted-foreground">不响应指针，方向键跳过</span>
          </SpecRow>
        </div>
      </Section>

      <Section title="图标与计数" note="图标 16px 放在文字前；计数放在文字后，用三级文字色，不用徽标抢注意力。">
        <Stage className="block">
          <Tabs defaultValue="positions">
            <TabsList aria-label="账户视图">
              <TabsTrigger value="overview" icon={<IconChartPie />}>
                概览
              </TabsTrigger>
              <TabsTrigger value="positions" icon={<IconListDetails />}>
                持仓 <Count>12</Count>
              </TabsTrigger>
              <TabsTrigger value="trades" icon={<IconReceipt />}>
                成交 <Count>48</Count>
              </TabsTrigger>
            </TabsList>
          </Tabs>
        </Stage>
      </Section>

      <Section title="使用规则">
        <Rules>
          <Rule>用于同一对象的并列视图（概览 / 持仓 / 成交），切换不丢失页面上的其他状态。</Rule>
          <Rule>标签文字 2–4 个字，名词，不写动作。</Rule>
          <Rule>标签正下方紧接着就是它控制的内容才用 Tabs（底边线）；标签与内容之间隔着搜索框、工具条或页头时，用填充样式的分类筛选。</Rule>
          <Rule kind="dont">不要用它做互斥的筛选或时间粒度，那是分段控件。</Rule>
          <Rule kind="dont">不要给面板切换加位移或滑动，最多 100ms 淡入；内容区来回晃会拖慢阅读。</Rule>
        </Rules>
      </Section>
    </Page>
  ),
}

const POSITIONS = [
  { name: "沪深 300 ETF", qty: "12,000", pnl: "+1,284.00", up: true },
  { name: "中证 500 ETF", qty: "8,000", pnl: "-326.40", up: false },
  { name: "黄金 ETF", qty: "3,500", pnl: "+512.75", up: true },
]
const TRADES = [
  { time: "14:52:08", name: "黄金 ETF", side: "买入", price: "5.812", qty: "1,500" },
  { time: "10:31:44", name: "中证 500 ETF", side: "卖出", price: "6.104", qty: "2,000" },
]

function AccountTabs() {
  return (
    <Tabs defaultValue="overview" className="w-full max-w-2xl">
      <TabsList aria-label="账户视图">
        <TabsTrigger value="overview">概览</TabsTrigger>
        <TabsTrigger value="positions">
          持仓 <Count>{POSITIONS.length}</Count>
        </TabsTrigger>
        <TabsTrigger value="trades">
          成交 <Count>{TRADES.length}</Count>
        </TabsTrigger>
      </TabsList>
      <TabsContent value="overview" className="grid grid-cols-3 gap-4 py-5">
        {[
          ["总资产", "286,430.18"],
          ["当日盈亏", "+1,470.35"],
          ["可用资金", "42,108.00"],
        ].map(([label, amount]) => (
          <div key={label} className="flex flex-col gap-1">
            <span className="text-small text-muted-foreground">{label}</span>
            <span className="num text-subtitle font-semibold text-foreground">{amount}</span>
          </div>
        ))}
      </TabsContent>
      <TabsContent value="positions" className="py-2">
        <table className="w-full text-control">
          <tbody>
            {POSITIONS.map((p) => (
              <tr key={p.name} className="border-b border-border-subtle last:border-b-0">
                <td className="py-2.5 text-foreground">{p.name}</td>
                <td className="py-2.5 text-right text-muted-foreground">{p.qty}</td>
                <td className={p.up ? "py-2.5 text-right text-market-up" : "py-2.5 text-right text-market-down"}>{p.pnl}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </TabsContent>
      <TabsContent value="trades" className="py-2">
        <table className="w-full text-control">
          <tbody>
            {TRADES.map((t) => (
              <tr key={t.time} className="border-b border-border-subtle last:border-b-0">
                <td className="py-2.5 text-faint-foreground">{t.time}</td>
                <td className="py-2.5 text-foreground">{t.name}</td>
                <td className="py-2.5 text-muted-foreground">{t.side}</td>
                <td className="py-2.5 text-right text-muted-foreground">{t.price}</td>
                <td className="py-2.5 text-right text-muted-foreground">{t.qty}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </TabsContent>
    </Tabs>
  )
}

export const 交互: Story = {
  render: () => (
    <Page
      title="交互"
      lead="点标签或用方向键切换，看指示条滑动、面板淡入。工具栏「动效 → 慢放 ×5」能看清指示条的位移和宽度一起变化。"
    >
      <Section title="账户视图" note="Tab 进入标签栏后用 ← → 切换并直接选中，Home / End 到首尾；再按 Tab 进入面板。">
        <Stage className="block py-8">
          <AccountTabs />
        </Stage>
      </Section>

      <Section title="动效参数">
        <div className="rounded-lg border border-border bg-background px-6">
          <SpecRow name="指示条" value="220ms · ease-move">
            <span className="text-small text-muted-foreground">transform + width；首次出现与窗口缩放时直接落位</span>
          </SpecRow>
          <SpecRow name="面板" value="100ms · ease-enter">
            <span className="text-small text-muted-foreground">只淡入，不位移；旧面板直接移除，不做淡出</span>
          </SpecRow>
          <SpecRow name="文字颜色、hover 底色" value="0ms">
            <span className="text-small text-muted-foreground">瞬时切换</span>
          </SpecRow>
        </div>
      </Section>
    </Page>
  ),
}
