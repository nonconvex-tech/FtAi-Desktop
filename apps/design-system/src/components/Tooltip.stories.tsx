import type { Meta, StoryObj } from "@storybook/react-vite"
import { IconLayoutSidebar, IconMessagePlus, IconSearch, IconSettings, IconShare, IconTrash } from "@tabler/icons-react"
import { Page, Rule, Rules, Section, SpecRow, Stage } from "../docs/kit"
import { Button, IconButton } from "@ftai/design-system"
import { Tooltip, TooltipProvider } from "./Tooltip"

const meta = {
  title: "组件/提示 Tooltip",
  decorators: [
    (Story) => (
      <TooltipProvider>
        <Story />
      </TooltipProvider>
    ),
  ],
} satisfies Meta

export default meta
type Story = StoryObj<typeof meta>

export const 规格: Story = {
  render: () => (
    <Page
      title="提示 Tooltip"
      lead="反色小标签，告诉用户图标按钮是什么、快捷键是什么。悬停 400ms 出现，移到相邻按钮零延迟切换，离开立即消失。"
    >
      <Section title="外观" note="下面三个提示固定打开，方便对照。最宽 240px，超出换行；快捷键跟在文字后面，颜色降到 60%。">
        <Stage className="items-start justify-around pt-8 pb-24">
          <Tooltip content="新建会话" side="bottom" open>
            <IconButton label="新建会话" icon={<IconMessagePlus />} />
          </Tooltip>
          <Tooltip content="搜索会话" shortcut="⌘K" side="bottom" open>
            <IconButton label="搜索会话" icon={<IconSearch />} />
          </Tooltip>
          <Tooltip content="工作区里还有 2 个会话在运行，等它们结束后才能删除" side="bottom" open>
            <span tabIndex={0} className="focus-ring rounded-full">
              <IconButton label="删除工作区" icon={<IconTrash />} disabled />
            </span>
          </Tooltip>
        </Stage>
      </Section>

      <Section title="规格">
        <div className="rounded-lg border border-border bg-background px-6">
          <SpecRow name="配色" value="bg-foreground · text-background">
            <span className="text-small text-muted-foreground">
              反色。提示常落在菜单、弹层、对话框上，这些面都是 popover 色，同色会糊成一片；反色在任何表面上都一眼可辨，也表明它只是标签、不能点。
            </span>
          </SpecRow>
          <SpecRow name="文字" value="text-small · 12px / 18px">
            <span className="text-small text-muted-foreground">一句话，名词或动宾短语，不加句号。</span>
          </SpecRow>
          <SpecRow name="外形" value="rounded-md 8px · px-2 py-1">
            <span className="text-small text-muted-foreground">不加阴影、不加箭头，与触发元素相距 6px。</span>
          </SpecRow>
          <SpecRow name="宽度" value="≤ 240px">
            <span className="text-small text-muted-foreground">超出换行。需要更多说明就不是提示了，改用弹出层。</span>
          </SpecRow>
          <SpecRow name="快捷键" value="shortcut · 60% 不透明度">
            <span className="text-small text-muted-foreground">写成系统符号：⌘ ⇧ ⌥ ⌃，Windows 上写 Ctrl+K。</span>
          </SpecRow>
        </div>
      </Section>

      <Section title="使用规则">
        <Rules>
          <Rule>纯图标按钮一律配提示，文案与按钮的 aria-label 相同。</Rule>
          <Rule>应用根部挂一个 TooltipProvider，相邻目标零延迟靠它共享计时。</Rule>
          <Rule>禁用的按钮收不到悬停。要说明为什么不可用，就像上面第三个例子那样包一层可聚焦的 span 再挂提示。</Rule>
          <Rule kind="dont">不要给已有文字的按钮再配同样内容的提示。</Rule>
          <Rule kind="dont">不要用原生 title 属性代替提示，长文本截断后看全名的辅助场景除外。</Rule>
          <Rule kind="dont">不要在提示里放链接、按钮等可交互内容，用弹出层。</Rule>
        </Rules>
      </Section>
    </Page>
  ),
}

const TOOLBAR = [
  { label: "新建会话", shortcut: "⌘N", icon: <IconMessagePlus /> },
  { label: "搜索会话", shortcut: "⌘K", icon: <IconSearch /> },
  { label: "切换侧栏", shortcut: "⌘B", icon: <IconLayoutSidebar /> },
  { label: "分享会话", icon: <IconShare /> },
  { label: "设置", shortcut: "⌘,", icon: <IconSettings /> },
]

export const 交互: Story = {
  render: () => (
    <Page
      title="提示的节奏"
      lead="先悬停任意一个按钮等提示出现，再沿工具栏滑过去：后面的提示零延迟、不播动画，直接换内容。离开超过 300ms 再回来，又要重新等 400ms。顶部工具栏「动效 → 慢放 ×5」能看清进场。"
    >
      <Section title="工具栏">
        <Stage className="justify-center py-16">
          <div className="flex items-center gap-1 rounded-full border border-border bg-background p-1">
            {TOOLBAR.map(({ label, shortcut, icon }) => (
              <Tooltip key={label} content={label} shortcut={shortcut}>
                <IconButton label={label} icon={icon} />
              </Tooltip>
            ))}
          </div>
          <Tooltip content="保存当前工作区布局" shortcut="⌘S" side="right">
            <Button variant="secondary">按下时提示立即关闭</Button>
          </Tooltip>
        </Stage>
      </Section>

      <Section title="动效参数">
        <div className="rounded-lg border border-border bg-background px-6">
          <SpecRow name="首次出现" value="延迟 400ms">
            <span className="text-small text-muted-foreground">指针只是划过时不出现。</span>
          </SpecRow>
          <SpecRow name="相邻切换" value="300ms 内 · 0ms · 无动画">
            <span className="text-small text-muted-foreground">
              Radix 给 data-state="instant-open"，这一态不挂动画类，内容直接替换。
            </span>
          </SpecRow>
          <SpecRow name="进场" value="160ms · ease-enter">
            <span className="text-small text-muted-foreground">淡入 + 从 96% 放大，原点在触发元素一侧（transform-origin 由 Radix 给），不位移。</span>
          </SpecRow>
          <SpecRow name="退场" value="0ms">
            <span className="text-small text-muted-foreground">离开、按下或按 Esc 立即消失；closed 态没有动画，Presence 直接卸载。</span>
          </SpecRow>
          <SpecRow name="减少动态效果" value="--enter-scale → 1">
            <span className="text-small text-muted-foreground">只剩淡入。</span>
          </SpecRow>
        </div>
      </Section>
    </Page>
  ),
}
