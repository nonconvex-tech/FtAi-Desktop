import type { Meta, StoryObj } from "@storybook/react-vite"
import { IconArrowUp, IconBook, IconChartCandle, IconFolder, IconPaperclip, IconPlug, IconTerminal2 } from "@tabler/icons-react"
import { useState, type ReactNode } from "react"
import { Page, Rule, Rules, Section, Stage } from "../docs/kit"
import { Badge } from "./Badge"
import { Button, IconButton } from "./Button"
import { Card, CardContent, CardDescription, CardFooter, CardHeader, CardTitle } from "./Card"

const meta = {
  title: "组件/卡片 Card",
  component: Card,
} satisfies Meta<typeof Card>

export default meta
type Story = StoryObj<typeof meta>

function VariantLabel({ name, cls, children }: { name: string; cls: string; children: ReactNode }) {
  return (
    <div className="flex min-w-0 flex-col gap-3">
      {children}
      <div className="flex flex-col">
        <span className="text-control font-medium text-foreground">{name}</span>
        <span className="font-mono text-caption text-faint-foreground">{cls}</span>
      </div>
    </div>
  )
}

export const 规格: Story = {
  render: () => (
    <Page
      title="卡片 Card"
      lead="12px 圆角、16px 内边距、子块间距 12px。三种：内容卡片靠描边，浮起的面才有阴影，整卡可点的卡片 hover 描边加深、按下叠一层状态色。"
    >
      <Section title="三种变体" note="第三张可以悬停、按住、用 Tab 聚焦。卡片本身没有任何过渡，变化全部瞬时。">
        <Stage className="grid grid-cols-3 items-start gap-6">
          <VariantLabel name="plain" cls="border-border · 无阴影">
            <Card>
              <CardHeader>
                <CardTitle>本周持仓变化</CardTitle>
                <CardDescription>更新于 14:32</CardDescription>
              </CardHeader>
              <CardContent className="text-muted-foreground">新增 2 只，减仓 1 只，整体仓位从 62% 升到 68%。</CardContent>
            </Card>
          </VariantLabel>
          <VariantLabel name="raised" cls="shadow-raised · 无描边">
            <Card variant="raised" className="gap-2 p-3">
              <span className="min-h-11 px-1 text-body text-faint-foreground">问点什么，或输入 / 调用技能</span>
              <CardFooter className="justify-between">
                <IconButton size="sm" label="添加附件" icon={<IconPaperclip />} />
                <IconButton size="sm" variant="primary" label="发送" icon={<IconArrowUp />} />
              </CardFooter>
            </Card>
          </VariantLabel>
          <VariantLabel name="interactive" cls="hover:border-strong · active:+pressed">
            <Card variant="interactive">
              <span className="flex flex-col gap-0.5">
                <span className="text-body font-medium text-foreground">研究笔记</span>
                <span className="text-small text-muted-foreground">12 个会话 · 2 小时前</span>
              </span>
              <span className="font-mono text-caption text-faint-foreground">~/Documents/research</span>
            </Card>
          </VariantLabel>
        </Stage>
      </Section>

      <Section title="结构" note="CardHeader（标题 + 描述）、CardContent、CardFooter 都是可选的，间距由卡片统一给。">
        <Stage>
          <Card className="w-96">
            <CardHeader>
              <div className="flex items-center justify-between gap-2">
                <CardTitle>企业微信助手</CardTitle>
                <Badge tone="primary">有更新</Badge>
              </div>
              <CardDescription>0.4.2 · 可更新到 0.5.0</CardDescription>
            </CardHeader>
            <CardContent className="text-muted-foreground">把企业微信里的会话同步到 FtAi，按客户整理待办与跟进记录。</CardContent>
            <CardFooter>
              <Button size="sm" variant="primary">
                更新
              </Button>
              <Button size="sm" variant="ghost">
                设置
              </Button>
            </CardFooter>
          </Card>
        </Stage>
      </Section>

      <Section title="使用规则">
        <Rules>
          <Rule>嵌在消息流、设置页、能力中心里的卡片用 plain；raised 只给真正浮在内容之上的面：输入框外壳、悬浮工具条。</Rule>
          <Rule>
            可点卡片不做按压缩放：卡片面积大、里面是成段文字，缩到 0.99 会让文字重新栅格化发虚，相邻卡片的边缘一起晃。和列表行同一条规则，大面积按下只换底色。
          </Rule>
          <Rule>整卡可点时，卡片里不要再放按钮或链接（可点元素不能嵌套）。需要多个操作就用 plain 卡片加明确的按钮，如上面的插件卡片。</Rule>
          <Rule>可点卡片渲染成 &lt;button&gt;，里面只放 span 与图标；CardHeader 等子部件是 div，给 plain 与 raised 用。</Rule>
          <Rule kind="dont">不要给 plain 卡片加阴影来「提层次」，内容区靠描边分组。</Rule>
          <Rule kind="dont">不要用 hover 放大、上浮或加阴影表达可点。</Rule>
        </Rules>
      </Section>
    </Page>
  ),
}

const WORKSPACES = [
  { name: "研究笔记", path: "~/Documents/research", meta: "12 个会话 · 2 小时前", icon: <IconFolder /> },
  { name: "量化回测", path: "~/Projects/backtest", meta: "5 个会话 · 昨天", icon: <IconChartCandle /> },
  { name: "ftai-desktop", path: "~/build/ft-ai-desktop", meta: "38 个会话 · 3 天前", icon: <IconTerminal2 /> },
  { name: "客户周报", path: "~/Documents/weekly", meta: "4 个会话 · 上周", icon: <IconFolder /> },
]

const GUIDES = [
  { title: "插件开发入门", desc: "用模板在 10 分钟内做出第一个双半插件", icon: <IconPlug /> },
  { title: "数据源接入", desc: "把内部行情或研报服务接成数据源", icon: <IconBook /> },
]

function WorkspaceGrid() {
  const [opened, setOpened] = useState<string | null>(null)
  return (
    <div className="flex w-full flex-col gap-6">
      <div className="grid grid-cols-2 gap-3">
        {WORKSPACES.map((ws) => (
          <Card key={ws.name} variant="interactive" className="flex-row items-center gap-3" onClick={() => setOpened(ws.name)}>
            <span className="grid size-9 shrink-0 place-items-center rounded-md bg-muted text-muted-foreground [&_svg]:size-[18px]">
              {ws.icon}
            </span>
            <span className="flex min-w-0 flex-col">
              <span className="truncate text-control font-medium text-foreground">{ws.name}</span>
              <span className="truncate font-mono text-caption text-faint-foreground">{ws.path}</span>
              <span className="truncate text-small text-muted-foreground">{ws.meta}</span>
            </span>
          </Card>
        ))}
      </div>
      <div className="grid grid-cols-2 gap-3">
        {GUIDES.map((guide) => (
          <Card key={guide.title} variant="interactive" asChild>
            <a
              href={`#${guide.title}`}
              onClick={(event) => {
                event.preventDefault()
                setOpened(`文档「${guide.title}」`)
              }}
            >
              <span className="flex items-center gap-2 text-control font-medium text-foreground [&_svg]:size-4 [&_svg]:text-muted-foreground">
                {guide.icon}
                {guide.title}
              </span>
              <span className="text-small text-muted-foreground">{guide.desc}</span>
            </a>
          </Card>
        ))}
      </div>
      <p className="text-small text-muted-foreground" aria-live="polite">
        {opened ? `已打开 ${opened.startsWith("文档") ? opened : `工作区「${opened}」`}` : "点一张卡片"}
      </p>
    </div>
  )
}

export const 交互: Story = {
  render: () => (
    <Page
      title="可点卡片"
      lead="悬停描边加深，按住叠一层 pressed 状态色，松开即触发。键盘 Tab 聚焦显示 2px 强调色外框，回车或空格打开。整组卡片没有缩放和位移，慢放 ×5 下也只有瞬时的颜色变化。"
    >
      <Section title="最近的工作区" note="默认渲染成 <button>：卡片里的内容只用 span，不放标题标签和其他可点元素。">
        <Stage>
          <WorkspaceGrid />
        </Stage>
      </Section>
    </Page>
  ),
}
