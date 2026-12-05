import type { Meta, StoryObj } from "@storybook/react-vite"
import type { ReactNode } from "react"
import { Page, Rule, Rules, Section } from "../docs/kit"
import { cn } from "@ftai/design-system"

const meta = { title: "基础/颜色 Color" } satisfies Meta
export default meta
type Story = StoryObj<typeof meta>

/** 同一块内容在浅色与深色下并排画出：.dark 类加在容器上，token 就按深色取值。 */
function BothThemes({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
      {(["", "dark"] as const).map((theme) => (
        <div key={theme || "light"} className={cn(theme, "rounded-lg border border-border bg-background p-5 text-foreground", className)}>
          <div className="mb-3 text-caption text-faint-foreground">{theme ? "深色" : "浅色"}</div>
          {children}
        </div>
      ))}
    </div>
  )
}

const GRAY_USE: Record<number, string> = {
  1: "页面底",
  2: "侧栏、面板",
  3: "填充控件",
  4: "填充 hover",
  5: "填充按下",
  6: "",
  7: "",
  8: "",
  9: "",
  10: "三级文字",
  11: "次级文字",
  12: "正文",
}

function GrayScale() {
  return (
    <div className="grid grid-cols-12 gap-1">
      {Array.from({ length: 12 }, (_, i) => i + 1).map((step) => (
        <div key={step} className="flex flex-col gap-1">
          <div className="h-12 rounded-sm border border-border-subtle" style={{ background: `var(--gray-${step})` }} />
          <span className="num text-caption text-muted-foreground">{step}</span>
          <span className="text-caption leading-tight text-faint-foreground">{GRAY_USE[step]}</span>
        </div>
      ))}
    </div>
  )
}

const SURFACES = [
  { token: "background", cls: "bg-background", use: "窗口与页面底" },
  { token: "surface", cls: "bg-surface", use: "侧栏、次级面板、代码块" },
  { token: "card", cls: "bg-card", use: "内容卡片、输入框外壳" },
  { token: "popover", cls: "bg-popover", use: "菜单、弹层、对话框、Toast" },
  { token: "muted", cls: "bg-muted", use: "次要按钮、分段轨道、中性徽标" },
]

function Surfaces() {
  return (
    <div className="flex flex-col gap-2">
      {SURFACES.map(({ token, cls, use }) => (
        <div key={token} className="flex items-center gap-3">
          <div className={cn("h-9 w-16 shrink-0 rounded-md border border-border", cls)} />
          <div className="flex min-w-0 flex-col">
            <code className="text-small text-foreground">{token}</code>
            <span className="text-caption text-faint-foreground">{use}</span>
          </div>
        </div>
      ))}
    </div>
  )
}

function TextTiers() {
  return (
    <div className="flex flex-col gap-2">
      <p className="text-body text-foreground">foreground · 正文与标题：今日持仓收益 +1.28%</p>
      <p className="text-body text-muted-foreground">muted-foreground · 次级：上次同步于 3 分钟前</p>
      <p className="text-body text-faint-foreground">faint-foreground · 三级：时间戳、占位符、元信息</p>
      <p className="text-body text-link">link · 链接与内联操作：查看全部会话</p>
    </div>
  )
}

function Borders() {
  return (
    <div className="flex flex-col gap-3">
      {[
        ["border-subtle", "border-border-subtle", "卡片内分隔线（6%）"],
        ["border", "border-border", "卡片、表格、面板外框（10%）"],
        ["border-strong", "border-border-strong", "输入框、悬停描边（18%）"],
        ["border-control", "border-border-control", "复选框这类小控件的外框，对底色 ≥ 3:1（浅色 50%、深色 40%）"],
      ].map(([name, cls, use]) => (
        <div key={name} className="flex items-center gap-3">
          <div className={cn("h-9 w-16 shrink-0 rounded-md border bg-card", cls)} />
          <div className="flex flex-col">
            <code className="text-small">{name}</code>
            <span className="text-caption text-faint-foreground">{use}</span>
          </div>
        </div>
      ))}
    </div>
  )
}

/** 状态层落在三种底上：纯色、页面底、模拟毛玻璃的渐变。因为是前景色叠透明度，三处表现一致。 */
function StateLayers() {
  const grounds = [
    { name: "页面底", style: { background: "var(--background)" } },
    { name: "侧栏", style: { background: "var(--surface)" } },
    {
      name: "毛玻璃",
      style: { background: "linear-gradient(135deg, color-mix(in oklab, var(--primary) 18%, var(--surface)), color-mix(in oklab, var(--warning) 14%, var(--surface)))" },
    },
  ]
  return (
    <div className="grid grid-cols-3 gap-2">
      {grounds.map((g) => (
        <div key={g.name} className="flex flex-col gap-1 rounded-md border border-border-subtle p-2" style={g.style}>
          <span className="px-2 text-caption text-faint-foreground">{g.name}</span>
          <div className="flex h-control-sm items-center rounded-md px-2 text-control">静止</div>
          <div className="flex h-control-sm items-center rounded-md bg-hover px-2 text-control">hover 4.5%</div>
          <div className="flex h-control-sm items-center rounded-md bg-selected px-2 text-control font-medium">选中 7%</div>
          <div className="flex h-control-sm items-center rounded-md bg-pressed px-2 text-control">按下 9%</div>
        </div>
      ))}
    </div>
  )
}

const STATUS = [
  { name: "primary", text: "text-link-strong", bg: "bg-primary/8", label: "进行中" },
  { name: "success", text: "text-success-strong", bg: "bg-success/8", label: "已连接" },
  { name: "warning", text: "text-warning-strong", bg: "bg-warning/8", label: "即将过期" },
  { name: "destructive", text: "text-destructive-strong", bg: "bg-destructive/8", label: "同步失败" },
  { name: "info", text: "text-info-strong", bg: "bg-info/8", label: "有更新" },
]

function StatusColors() {
  return (
    <div className="flex flex-wrap gap-2">
      {STATUS.map((s) => (
        <span key={s.name} className={cn("inline-flex h-6 items-center gap-1.5 rounded-full px-2.5 text-small font-medium", s.text, s.bg)}>
          <span className="size-1.5 rounded-full bg-current" />
          {s.label}
        </span>
      ))}
    </div>
  )
}

const QUOTES = [
  { name: "沪深300", price: "3,912.48", change: 1.28 },
  { name: "中证500", price: "5,736.02", change: -0.64 },
  { name: "恒生科技", price: "4,105.77", change: 0 },
]

function Market() {
  return (
    <table className="w-full text-control">
      <tbody>
        {QUOTES.map((q) => {
          const tone = q.change > 0 ? "text-market-up" : q.change < 0 ? "text-market-down" : "text-market-flat"
          return (
            <tr key={q.name} className="border-b border-border-subtle last:border-b-0">
              <td className="py-1.5 text-foreground">{q.name}</td>
              <td className={cn("py-1.5 text-right", tone)}>{q.price}</td>
              <td className="py-1.5 pl-3 text-right">
                <span className={cn("inline-block min-w-16 rounded-sm px-1.5 text-right font-medium", tone, q.change > 0 ? "bg-market-up/12" : q.change < 0 ? "bg-market-down/12" : "bg-muted")}>
                  {q.change > 0 ? "+" : ""}
                  {q.change.toFixed(2)}%
                </span>
              </td>
            </tr>
          )
        })}
      </tbody>
    </table>
  )
}

export const 色板: Story = {
  render: () => (
    <Page
      title="颜色"
      lead="中性色承担全部结构，只有一个强调蓝。层级靠明度区分，不靠色相；状态色只出现在状态上。组件只用语义 token，明暗主题由 token 自己切换，组件里不写 dark: 分支。"
    >
      <Section title="中性色阶（原子层）" note="12 阶无彩度石墨灰，1 最浅、12 最深；深色主题整条翻转。只在 tokens.css 里被语义 token 引用，组件不直接使用。">
        <BothThemes>
          <GrayScale />
        </BothThemes>
      </Section>
      <Section title="表面" note="由低到高五层。浅色下卡片与弹层同为白色，靠描边和阴影分层；深色下每升一层亮约 +0.03，浮起的层更亮。">
        <BothThemes>
          <Surfaces />
        </BothThemes>
      </Section>
      <Section title="文字" note="三级文字对页面底都达到 4.5:1。实心蓝加深到 L 0.55，压白字 4.9:1；深色下实心蓝作文字不够亮，链接色单独一个 token。">
        <BothThemes>
          <TextTiers />
        </BothThemes>
      </Section>
      <Section title="描边" note="三档，前景色叠透明度。内容区卡片靠描边划界，不加阴影。">
        <BothThemes>
          <Borders />
        </BothThemes>
      </Section>
      <Section title="交互状态层" note="hover、选中、按下三档 scrim，纯黑/纯白叠透明度，铺在纯色、侧栏和毛玻璃上表现一致。取代现有 5 套各自命名的 hover 底色。">
        <BothThemes>
          <StateLayers />
        </BothThemes>
      </Section>
      <Section title="状态色" note="文字直接用语义色；浅底用 /8 透明度，压在浅底上的小字用加深一档的 -strong（primary 用 link-strong）。">
        <BothThemes>
          <StatusColors />
        </BothThemes>
      </Section>
      <Section title="行情色" note="红涨绿跌，独立于成功/失败语义；平盘用三级文字色。数字一律等宽。">
        <BothThemes>
          <Market />
        </BothThemes>
      </Section>
      <Section title="规则">
        <Rules>
          <Rule>新表面先在表面层级上定位；落在毛玻璃上的行态用状态层，不用带色 token 加透明度。</Rule>
          <Rule>一个区域里强调蓝只给一个主操作；选中态用状态层或 primary-subtle，不整块涂蓝。</Rule>
          <Rule kind="dont">不要写 red-500 这类调色板类：调色板已从 Tailwind 主题里移除，写了也不生成样式。</Rule>
          <Rule kind="dont">不要用行情红绿表达操作成功或失败，反过来也一样。</Rule>
        </Rules>
      </Section>
    </Page>
  ),
}
