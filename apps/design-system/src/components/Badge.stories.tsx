import type { Meta, StoryObj } from "@storybook/react-vite"
import { IconAlertTriangle, IconArrowUp, IconCheck, IconLock, IconSparkles, IconX } from "@tabler/icons-react"
import { useEffect, useState } from "react"
import { Page, Rule, Rules, Section, SpecRow, Stage } from "../docs/kit"
import { Badge, CountBadge, type BadgeTone, Button } from "@ftai/design-system"

const meta = {
  title: "组件/徽标 Badge",
  component: Badge,
  args: { children: "已同步", tone: "success", dot: false },
  argTypes: {
    tone: { control: "inline-radio", options: ["neutral", "primary", "success", "warning", "danger", "info"] },
    dot: { control: "inline-radio", options: [false, true, "pulse"] },
  },
} satisfies Meta<typeof Badge>

export default meta
type Story = StoryObj<typeof meta>

/** 调参台：右侧面板改色调与圆点。 */
export const 调参台: Story = {
  parameters: { layout: "centered" },
}

const TONES: { tone: BadgeTone; spec: string; label: string; dotLabel: string; use: string }[] = [
  { tone: "neutral", spec: "bg-muted · text-muted-foreground", label: "已停用", dotLabel: "离线", use: "默认：未启用、草稿、次要标签" },
  { tone: "primary", spec: "bg-primary/8 · text-link-strong", label: "新功能", dotLabel: "处理中", use: "需要注意但不是问题：新、有更新、推荐" },
  { tone: "success", spec: "bg-success/8 · text-success-strong", label: "已启用", dotLabel: "在线", use: "完成、正常、已连接" },
  { tone: "warning", spec: "bg-warning/8 · text-warning-strong", label: "即将到期", dotLabel: "重连中", use: "可能出问题：额度将满、凭据快过期" },
  { tone: "danger", spec: "bg-destructive/8 · text-destructive-strong", label: "安装失败", dotLabel: "已断开", use: "已经出问题，需要用户处理" },
  { tone: "info", spec: "bg-info/8 · text-info-strong", label: "测试版", dotLabel: "同步中", use: "中性的说明信息：测试版、只读" },
]

export const 规格: Story = {
  render: () => (
    <Page
      title="徽标 Badge"
      lead="只读的状态标签：20px 高的胶囊，11px 中粗字。六种色调，彩色的五种都是 8% 语义色浅底配加深一档的同色文字（-strong），两种主题下放在页面底、侧栏、卡片上都 ≥ 4.5:1。可带前置圆点或图标；计数用单独的计数徽标。"
    >
      <Section
        title="色调"
        note="色调表达语义，不表达分类：同一列表里不要用颜色区分类别。primary 的文字用 link 色，深色主题下实心蓝作文字不够亮。"
      >
        <div className="rounded-lg border border-border bg-background px-6">
          {TONES.map(({ tone, spec, label, dotLabel, use }) => (
            <SpecRow key={tone} name={tone} value={spec}>
              <Badge tone={tone}>{label}</Badge>
              <Badge tone={tone} dot>
                {dotLabel}
              </Badge>
              <span className="text-small text-faint-foreground">{use}</span>
            </SpecRow>
          ))}
        </div>
      </Section>

      <Section
        title="圆点与图标"
        note="圆点表示「状态」，图标表示「性质」。进行中的状态用呼吸圆点：只有外圈光晕在 0 与 25% 透明度之间往返，1 秒一程，圆点本身不闪。"
      >
        <div className="rounded-lg border border-border bg-background px-6">
          <SpecRow name="静态圆点" value="dot">
            <Badge tone="success" dot>
              已连接
            </Badge>
            <Badge tone="neutral" dot>
              未登录
            </Badge>
            <Badge tone="danger" dot>
              已断开
            </Badge>
          </SpecRow>
          <SpecRow name="呼吸圆点" value='dot="pulse"'>
            <Badge tone="info" dot="pulse">
              同步中
            </Badge>
            <Badge tone="primary" dot="pulse">
              运行中
            </Badge>
            <Badge tone="warning" dot="pulse">
              重连中
            </Badge>
          </SpecRow>
          <SpecRow name="图标" value="icon · 12px">
            <Badge tone="success" icon={<IconCheck />}>
              已验证
            </Badge>
            <Badge tone="primary" icon={<IconArrowUp />}>
              有更新
            </Badge>
            <Badge tone="neutral" icon={<IconLock />}>
              只读
            </Badge>
            <Badge tone="warning" icon={<IconAlertTriangle />}>
              额度将满
            </Badge>
            <Badge tone="primary" icon={<IconSparkles />}>
              推荐
            </Badge>
          </SpecRow>
        </div>
      </Section>

      <Section title="计数" note="数字等宽，一位数时是正圆；超过 99 显示「99+」。为 0 时是否隐藏由调用方决定。">
        <div className="rounded-lg border border-border bg-background px-6">
          <SpecRow name="位数" value="min-w 20px">
            <CountBadge count={3} />
            <CountBadge count={28} />
            <CountBadge count={99} />
            <CountBadge count={100} />
            <CountBadge count={2048} />
          </SpecRow>
          <SpecRow name="色调" value="同徽标">
            <CountBadge count={3} tone="primary" />
            <CountBadge count={12} tone="danger" />
            <CountBadge count={7} tone="success" />
            <span className="text-small text-faint-foreground">未读用 primary，错误数用 danger</span>
          </SpecRow>
        </div>
      </Section>

      <Section title="使用规则">
        <Rules>
          <Rule>文字两到四个字，说状态本身：「已启用」而不是「此插件已启用」。</Rule>
          <Rule>状态徽章只读、不可点击；配色用 10% 语义色浅底加同名前景色，中性态用 muted。长度不定的状态文本不截断。</Rule>
          <Rule>呼吸圆点只给真正在进行的事；结束后立即换成静态结果，不要一直呼吸。</Rule>
          <Rule>系统开启「减少动态效果」时光晕去掉，只留静态圆点。</Rule>
          <Rule kind="dont">徽标不可点。要能点的标签用按钮或筛选芯片，不要给徽标加 hover。</Rule>
          <Rule kind="dont">不要用实心深色底做徽标，会和主要按钮抢视线。</Rule>
        </Rules>
      </Section>
    </Page>
  ),
}

type SyncState = "idle" | "syncing" | "done" | "failed"

const SYNC_BADGE: Record<SyncState, { tone: BadgeTone; text: string; dot: boolean | "pulse" }> = {
  idle: { tone: "neutral", text: "未同步", dot: true },
  syncing: { tone: "info", text: "同步中", dot: "pulse" },
  done: { tone: "success", text: "已同步", dot: true },
  failed: { tone: "danger", text: "同步失败", dot: true },
}

function SyncDemo() {
  const [state, setState] = useState<SyncState>("idle")
  const [willFail, setWillFail] = useState(false)
  useEffect(() => {
    if (state !== "syncing") return
    const timer = window.setTimeout(() => setState(willFail ? "failed" : "done"), 2400)
    return () => window.clearTimeout(timer)
  }, [state, willFail])
  const badge = SYNC_BADGE[state]
  return (
    <div className="flex w-full flex-col gap-4">
      <div className="flex items-center justify-between gap-4 rounded-md border border-border-subtle px-4 py-3">
        <div className="flex flex-col">
          <span className="text-control font-medium text-foreground">研究笔记</span>
          <span className="text-small text-muted-foreground">工作区 · 128 个文件</span>
        </div>
        <Badge tone={badge.tone} dot={badge.dot}>
          {badge.text}
        </Badge>
      </div>
      <div className="flex flex-wrap gap-2">
        <Button
          size="sm"
          variant="primary"
          disabled={state === "syncing"}
          onClick={() => {
            setWillFail(false)
            setState("syncing")
          }}
        >
          同步
        </Button>
        <Button
          size="sm"
          disabled={state === "syncing"}
          onClick={() => {
            setWillFail(true)
            setState("syncing")
          }}
        >
          同步（模拟失败）
        </Button>
        <Button size="sm" variant="ghost" onClick={() => setState("idle")}>
          重置
        </Button>
      </div>
    </div>
  )
}

function UnreadDemo() {
  const [count, setCount] = useState(3)
  return (
    <div className="flex w-full flex-col gap-4">
      <div className="flex items-center justify-between gap-4 rounded-md border border-border-subtle px-4 py-3">
        <span className="text-control text-foreground">企业微信助手</span>
        {count > 0 && <CountBadge count={count} tone="primary" />}
      </div>
      <div className="flex flex-wrap gap-2">
        <Button size="sm" onClick={() => setCount((c) => c + 1)}>
          来一条
        </Button>
        <Button size="sm" onClick={() => setCount((c) => c + 37)}>
          来 37 条
        </Button>
        <Button size="sm" variant="ghost" icon={<IconX />} onClick={() => setCount(0)}>
          全部已读
        </Button>
      </div>
    </div>
  )
}

export const 用法: Story = {
  render: () => (
    <Page
      title="徽标的用法"
      lead="状态切换时徽标直接换成新结果，颜色与文字瞬时变化，不做过渡。工具栏「动效 → 慢放 ×5」对徽标无影响——它本来就没有过渡；呼吸周期也不随慢放变化。"
    >
      <Section title="同步状态" note="点「同步」：未同步 → 同步中（呼吸）→ 2.4 秒后已同步。失败时换成危险色，提醒用户处理。">
        <Stage>
          <SyncDemo />
        </Stage>
      </Section>
      <Section title="未读计数" note="未读为 0 时不渲染徽标；超过 99 显示 99+，宽度随位数增长，数字等宽不抖。">
        <Stage>
          <UnreadDemo />
        </Stage>
      </Section>
      <Section title="插件列表里的状态" note="同一行最多一个状态徽标；需要说明原因时写在描述里，不要叠第二个徽标。">
        <Stage className="flex-col items-stretch gap-0 p-0">
          {[
            { name: "自选股", desc: "实时行情与分时图", badge: <Badge tone="success">已启用</Badge> },
            { name: "企业微信助手", desc: "0.4.2 可更新到 0.5.0", badge: <Badge tone="primary" icon={<IconArrowUp />}>有更新</Badge> },
            { name: "内置终端", desc: "上次使用于 3 天前", badge: <Badge>已停用</Badge> },
            { name: "数据源 · Wind", desc: "凭据已过期，重新登录后恢复", badge: <Badge tone="danger">需要登录</Badge> },
          ].map((item) => (
            <div key={item.name} className="flex items-center justify-between gap-4 border-b border-border-subtle px-6 py-3 last:border-b-0">
              <div className="flex flex-col">
                <span className="text-control font-medium text-foreground">{item.name}</span>
                <span className="text-small text-muted-foreground">{item.desc}</span>
              </div>
              {item.badge}
            </div>
          ))}
        </Stage>
      </Section>
    </Page>
  ),
}
