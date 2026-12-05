import type { Meta, StoryObj } from "@storybook/react-vite"
import { IconChartLine, IconCheck, IconCopy, IconShare, IconStar } from "@tabler/icons-react"
import { useEffect, useState } from "react"
import { Page, Rule, Rules, Section, SpecRow, Stage } from "../docs/kit"
import { Button } from "@ftai/design-system"
import { Popover, PopoverClose, PopoverContent, PopoverTrigger } from "./Popover"

const meta = {
  title: "组件/弹出层 Popover",
} satisfies Meta

export default meta
type Story = StoryObj<typeof meta>

const SHARE_LINK = "https://ftai.chat/s/8Kq2Vd"

/** 分享会话：标题、说明、一个只读链接与复制按钮。规格页与交互页共用。 */
function SharePanel() {
  const [copied, setCopied] = useState(false)
  useEffect(() => {
    if (!copied) return
    const timer = window.setTimeout(() => setCopied(false), 1600)
    return () => window.clearTimeout(timer)
  }, [copied])
  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-col gap-0.5">
        <span className="text-control font-semibold text-foreground">分享会话</span>
        <span className="text-small text-muted-foreground">拿到链接的人可以查看对话内容，不能继续提问。</span>
      </div>
      <div className="flex items-center gap-2">
        <span className="num h-control-sm min-w-0 flex-1 truncate rounded-sm bg-muted px-2 font-mono text-small leading-[28px] text-muted-foreground">
          {SHARE_LINK}
        </span>
        <Button size="sm" variant="secondary" icon={copied ? <IconCheck /> : <IconCopy />} onClick={() => setCopied(true)}>
          {copied ? "已复制" : "复制"}
        </Button>
      </div>
    </div>
  )
}

export const 规格: Story = {
  render: () => (
    <Page title="弹出层 Popover" lead="点按钮打开、贴着按钮出现的一块面板，放菜单装不下的内容：一段说明、一组设置、一张详情卡。点外面或按 Esc 关闭。">
      <Section title="外观" note="固定打开，方便对照。">
        <Stage className="min-h-[200px] items-start pl-10">
          <Popover open>
            <PopoverTrigger asChild>
              <Button variant="secondary" size="sm" icon={<IconShare />}>
                分享
              </Button>
            </PopoverTrigger>
            <PopoverContent align="start">
              <SharePanel />
            </PopoverContent>
          </Popover>
        </Stage>
      </Section>

      <Section title="规格">
        <div className="rounded-lg border border-border bg-background px-6">
          <SpecRow name="容器" value="bg-popover · shadow-overlay · rounded-lg 12px">
            <span className="text-small text-muted-foreground">与下拉菜单同一层级、同一阴影。</span>
          </SpecRow>
          <SpecRow name="内边距" value="p-3 · 12px">
            <span className="text-small text-muted-foreground">内容区块之间 12px。</span>
          </SpecRow>
          <SpecRow name="宽度" value="默认 320px">
            <span className="text-small text-muted-foreground">按内容用 className 调整；放不下时收到视口可用宽度。</span>
          </SpecRow>
          <SpecRow name="位置" value="与触发元素相距 6px">
            <span className="text-small text-muted-foreground">默认在下方居中，放不下时翻到对侧，离窗口边缘至少 8px。</span>
          </SpecRow>
          <SpecRow name="动效" value="同下拉菜单">
            <span className="text-small text-muted-foreground">进场 160ms 位移 4px + 从 96% 放大；退场 100ms 只淡出。</span>
          </SpecRow>
        </div>
      </Section>

      <Section title="使用规则">
        <Rules>
          <Rule>适合用完即走的轻量内容。改动当场生效，不需要「保存」按钮。</Rule>
          <Rule>点外面就会关闭，所以要填两项以上、或者丢了会心疼的输入，改用对话框。</Rule>
          <Rule kind="dont">不要用弹出层做一列操作，那是下拉菜单。</Rule>
          <Rule kind="dont">不要在弹出层里再打开弹出层。</Rule>
        </Rules>
      </Section>
    </Page>
  ),
}

const SIDES = ["top", "right", "bottom", "left"] as const
const SIDE_LABEL = { top: "上方", right: "右侧", bottom: "下方", left: "左侧" }

function StockQuote() {
  const [watching, setWatching] = useState(false)
  return (
    <div className="flex flex-col gap-3">
      <div className="flex items-baseline justify-between gap-3">
        <div className="flex flex-col">
          <span className="text-control font-semibold text-foreground">贵州茅台</span>
          <span className="num text-caption text-faint-foreground">600519.SH</span>
        </div>
        <div className="num flex flex-col items-end">
          <span className="text-subtitle font-semibold text-market-up">1,523.80</span>
          <span className="text-small text-market-up">+18.60 +1.24%</span>
        </div>
      </div>
      <dl className="num grid grid-cols-2 gap-x-4 gap-y-1 text-small">
        {[
          ["今开", "1,506.00"],
          ["最高", "1,529.90"],
          ["最低", "1,501.20"],
          ["成交额", "48.6 亿"],
        ].map(([name, value]) => (
          <div key={name} className="flex justify-between">
            <dt className="text-faint-foreground">{name}</dt>
            <dd className="text-foreground">{value}</dd>
          </div>
        ))}
      </dl>
      <div className="flex justify-end gap-2">
        <Button size="sm" variant="secondary" icon={watching ? <IconCheck /> : <IconStar />} onClick={() => setWatching((value) => !value)}>
          {watching ? "已在自选" : "加入自选"}
        </Button>
        <PopoverClose asChild>
          <Button size="sm" variant="primary" icon={<IconChartLine />}>
            打开行情
          </Button>
        </PopoverClose>
      </div>
    </div>
  )
}

export const 交互: Story = {
  render: () => (
    <Page
      title="弹出层的动效"
      lead="弹出层从按钮一侧长出来：朝弹出方向位移 4px、从 96% 放大，同时淡入；关闭只淡出。顶部工具栏「动效 → 慢放 ×5」后依次点四个方向，看它从哪一侧长出。"
    >
      <Section title="四个方向" note="原点由 Radix 按实际弹出方向给出；放不下时自动翻到对侧，原点跟着翻。">
        <Stage className="justify-center gap-6 py-20">
          {SIDES.map((side) => (
            <Popover key={side}>
              <PopoverTrigger asChild>
                <Button variant="outline">{SIDE_LABEL[side]}</Button>
              </PopoverTrigger>
              <PopoverContent side={side} className="w-56">
                <p className="text-small text-muted-foreground">从{SIDE_LABEL[side]}弹出，原点贴着按钮。</p>
              </PopoverContent>
            </Popover>
          ))}
        </Stage>
      </Section>

      <Section title="真实内容" note="自选股快速查看与分享会话。Tab 在面板内移动，Esc 关闭并把焦点还给按钮。">
        <Stage className="gap-4">
          <Popover>
            <PopoverTrigger asChild>
              <Button variant="ghost" className="num">
                贵州茅台 <span className="text-market-up">+1.24%</span>
              </Button>
            </PopoverTrigger>
            <PopoverContent align="start" className="w-72">
              <StockQuote />
            </PopoverContent>
          </Popover>
          <Popover>
            <PopoverTrigger asChild>
              <Button variant="secondary" icon={<IconShare />}>
                分享
              </Button>
            </PopoverTrigger>
            <PopoverContent>
              <SharePanel />
            </PopoverContent>
          </Popover>
        </Stage>
      </Section>

      <Section title="动效参数">
        <div className="rounded-lg border border-border bg-background px-6">
          <SpecRow name="进场" value="160ms · ease-enter">
            <span className="text-small text-muted-foreground">淡入 + 位移 4px（--enter-offset）+ 从 96% 放大（--enter-scale）。</span>
          </SpecRow>
          <SpecRow name="退场" value="100ms · ease-exit">
            <span className="text-small text-muted-foreground">只淡出，不缩回。</span>
          </SpecRow>
          <SpecRow name="减少动态效果" value="位移、缩放归零">
            <span className="text-small text-muted-foreground">只剩淡入淡出。</span>
          </SpecRow>
        </div>
      </Section>
    </Page>
  ),
}
