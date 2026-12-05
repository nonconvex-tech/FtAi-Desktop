import type { Meta, StoryObj } from "@storybook/react-vite"
import {
  IconArrowUp,
  IconArrowsDiagonalMinimize2,
  IconChevronDown,
  IconCopy,
  IconDots,
  IconEyeOff,
  IconGitFork,
  IconInfoCircle,
  IconPencil,
  IconPlus,
  IconTrash,
  IconX,
} from "@tabler/icons-react"
import { useState, type ReactNode } from "react"
import { Page, Rule, Rules, Section, SpecRow, Stage } from "../docs/kit"
import {
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  IconButton,
  Tooltip,
  cn,
  type ButtonSize,
  type ButtonVariant,
} from "@ftai/design-system"

const meta = {
  title: "组件/按钮 Button",
  component: Button,
  args: { children: "保存更改", variant: "primary", size: "md", loading: false, disabled: false },
  argTypes: {
    variant: { control: "inline-radio", options: ["primary", "secondary", "outline", "ghost", "subtle", "destructive", "destructive-ghost", "link"] },
    size: { control: "inline-radio", options: ["xs", "sm", "md", "lg", "xl"] },
  },
} satisfies Meta<typeof Button>

export default meta
type Story = StoryObj<typeof meta>

/** 调参台：右侧面板改变体、尺寸、loading。 */
export const 调参台: Story = {
  parameters: { layout: "centered" },
}

const VARIANTS: { variant: ButtonVariant; label: string; use: string }[] = [
  { variant: "primary", label: "主要", use: "一屏最多一个：发送、保存、确认" },
  { variant: "secondary", label: "次要", use: "并列的常规操作，默认变体" },
  { variant: "outline", label: "描边", use: "落在有底色或图片上时替代次要" },
  { variant: "ghost", label: "幽灵", use: "需要正文色的轻量操作：对话框里的取消、卡片里的次要入口" },
  { variant: "subtle", label: "次级", use: "工具栏、标题栏、列表行内、输入框工具栏里的次级操作" },
  { variant: "destructive", label: "危险", use: "确认框里的删除、清空" },
  { variant: "destructive-ghost", label: "危险幽灵", use: "菜单与行内的删除入口" },
  { variant: "link", label: "链接", use: "句子里的操作，不缩放" },
]
const SIZES: { size: ButtonSize; px: number; use: string }[] = [
  { size: "xs", px: 24, use: "密集列表行内" },
  { size: "sm", px: 28, use: "标题栏、工具条" },
  { size: "md", px: 32, use: "默认：面板、对话框、设置行" },
  { size: "lg", px: 36, use: "表单主操作、空状态引导" },
  { size: "xl", px: 40, use: "登录、引导页等单一主操作" },
]

export const 规格: Story = {
  render: () => (
    <Page title="按钮 Button" lead="胶囊形，八种变体、五档高度。hover 瞬时变色；按下再深一档并缩到 97%，松开弹回；键盘聚焦显示 2px 强调色外框。">
      <Section title="变体" note="同一区域里主要按钮最多一个。危险操作的第一入口用危险幽灵，确认框里才用实心危险。">
        <div className="rounded-lg border border-border bg-background px-6">
          {VARIANTS.map(({ variant, label, use }) => (
            <SpecRow key={variant} name={label} value={variant}>
              <Button variant={variant}>{label}按钮</Button>
              <Button variant={variant} icon={<IconPlus />}>
                新建
              </Button>
              <Button variant={variant} disabled>
                不可用
              </Button>
              <span className="text-small text-faint-foreground">{use}</span>
            </SpecRow>
          ))}
        </div>
      </Section>

      <Section title="尺寸" note="默认 md（32px）。同一行里的控件用同一档高度，图标随档位缩放。">
        <div className="rounded-lg border border-border bg-background px-6">
          {SIZES.map(({ size, px, use }) => (
            <SpecRow key={size} name={size} value={`${px}px`}>
              <Button size={size} variant="primary">
                发送
              </Button>
              <Button size={size} variant="secondary" icon={<IconCopy />}>
                复制
              </Button>
              <IconButton size={size} label="更多操作" icon={<IconDots />} />
              <IconButton size={size} variant="secondary" label="关闭" icon={<IconX />} />
              <span className="text-small text-faint-foreground">{use}</span>
            </SpecRow>
          ))}
        </div>
      </Section>

      <InlineTier />

      <Section title="使用规则">
        <Rules>
          <Rule>纯图标按钮用 IconButton，label 必填，同时配同文案的 Tooltip。</Rule>
          <Rule>嵌在内容里、放不下 24px 的图标操作用 IconButton 的 inline 档，不手写 &lt;button&gt;，也不在 className 里改尺寸。</Rule>
          <Rule>异步操作传 loading：点击立即被拦截，超过 300ms 才出现 spinner，按钮宽度不变。</Rule>
          <Rule kind="dont">不要给 hover 变色加过渡，也不要在 hover 时位移或放大。</Rule>
          <Rule kind="dont">不要手写 &lt;button&gt; 重做一套按压效果；行与卡片的点击用列表行组件。</Rule>
        </Rules>
      </Section>
    </Page>
  ),
}

/** 带文字说明的 inline 示例：消息操作行、列表预览的行内删除、正文行尾的展开键、小窗画面上的控制键 */
function InlineTier() {
  const [showHitArea, setShowHitArea] = useState(false)
  // 只为演示把透明的点击区域涂上颜色
  const hit = showHitArea && "[&_button]:before:bg-link/20"
  const action = (label: string, icon: ReactNode) => (
    <Tooltip content={label}>
      <IconButton size="inline" label={label} icon={icon} className="text-muted-foreground" />
    </Tooltip>
  )
  return (
    <Section
      title="内容内嵌档 inline（仅 IconButton）"
      note="20px，图标 14px，点击区域透明地补到 24px、不占布局。只给嵌在内容里的图标操作：消息操作行、列表预览里的行内删除、正文行尾的展开键、小窗画面上的控制键。工具栏、标题栏、表单里的图标按钮仍从 xs（24px）起，和同一行的文字按钮、输入框同档。"
    >
      <div className={cn("flex flex-col gap-6 rounded-lg border border-border bg-background p-6", hit)}>
        <div className="flex flex-col items-end gap-1">
          <div className="max-w-[360px] rounded-xl bg-muted px-3.5 py-2 text-body text-foreground">把这段话改写得更简洁一些</div>
          <div className="flex items-center gap-0.5">
            {action("复制", <IconCopy />)}
            {action("编辑", <IconPencil />)}
            {action("从这里分叉", <IconGitFork />)}
            {action("本轮用量", <IconInfoCircle />)}
          </div>
        </div>
        <div className="flex w-[360px] flex-col gap-0.5 rounded-lg border border-border bg-popover p-1">
          {["第 12–18 行：处理断线重连", "第 40–44 行：初始化配置"].map((line) => (
            <div key={line} className="group flex items-center gap-2 rounded-md px-2 py-1 text-small text-foreground hover:bg-hover">
              <span className="min-w-0 flex-1 truncate">{line}</span>
              <IconButton size="inline" label={`移除「${line}」`} icon={<IconX />} className="text-muted-foreground opacity-0 group-hover:opacity-100 focus-visible:opacity-100" />
            </div>
          ))}
        </div>
        <p className="max-w-[420px] text-body text-foreground">
          公司主营新能源汽车的研发、生产与销售，产品覆盖乘用车与商用车…
          <IconButton size="inline" label="展开简介" icon={<IconChevronDown />} className="ms-0.5 align-middle text-muted-foreground" />
        </p>
        <div className="relative h-28 w-56 overflow-hidden rounded-lg bg-[linear-gradient(135deg,var(--muted),var(--border-strong))]">
          <span className="absolute end-1.5 top-1.5 inline-flex gap-0.5 rounded-full bg-popover p-0.5 shadow-overlay">
            <IconButton size="inline" label="收起" icon={<IconArrowsDiagonalMinimize2 />} />
            <IconButton size="inline" label="隐藏" icon={<IconEyeOff />} />
          </span>
        </div>
      </div>
      <div>
        <Button size="xs" variant="outline" onClick={() => setShowHitArea((value) => !value)}>
          {showHitArea ? "隐藏点击区域" : "显示点击区域"}
        </Button>
      </div>
    </Section>
  )
}

export const 按压反馈: Story = {
  render: () => (
    <Page
      title="按压反馈"
      lead="按住不放看按下态，松开看回弹。顶部工具栏的「动效」切到慢放 ×5 能看清过程。用键盘 Tab 聚焦再按空格，外框立即出现、不做渐显。"
    >
      <Section title="文字按钮：缩到 97%" note="按下 60ms，松开用弹簧曲线 160ms 回到原位，约 4% 过冲。底色同时深一档，瞬时切换。">
        <Stage className="justify-center gap-4 py-12">
          <Button size="xl" variant="primary">
            按住我
          </Button>
          <Button size="xl" variant="secondary">
            按住我
          </Button>
          <Button size="xl" variant="outline">
            按住我
          </Button>
        </Stage>
      </Section>
      <Section title="图标按钮：缩到 92%" note="图标按钮小，3% 的变化看不出来，所以幅度更大。">
        <Stage className="justify-center gap-4 py-12">
          <IconButton size="lg" label="发送" variant="primary" icon={<IconArrowUp />} />
          <IconButton size="lg" label="复制" icon={<IconCopy />} />
          <IconButton size="lg" label="删除" variant="destructive-ghost" icon={<IconTrash />} />
        </Stage>
      </Section>
      <Section
        title="打开弹层的按钮：不缩放"
        note="下拉菜单、弹出层、对话框的触发器（带 aria-haspopup）按下只深底色。弹层按触发器在屏幕上的矩形定位，触发器一缩放，刚弹出的菜单就跟着晃；反馈由弹层的出现接上。由 pressable 统一排除，调用方不用写。"
      >
        <Stage className="justify-center gap-4 py-12">
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <IconButton size="lg" label="更多" icon={<IconDots />} />
            </DropdownMenuTrigger>
            <DropdownMenuContent side="right" align="start" sideOffset={8}>
              <DropdownMenuItem>重命名</DropdownMenuItem>
              <DropdownMenuItem>复制链接</DropdownMenuItem>
              <DropdownMenuItem>归档</DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button size="lg">
                排序方式
                <IconChevronDown />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="start">
              <DropdownMenuItem>最近更新</DropdownMenuItem>
              <DropdownMenuItem>名称</DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </Stage>
      </Section>
      <Section title="减少动态效果" note="系统开启「减少动态效果」时，缩放归零，只保留底色变化；不需要组件各自判断。" >
        <Rules>
          <Rule>按压缩放、弹层位移、对话框上浮全部读 --press-scale、--enter-offset 等变量，偏好打开时变量归零。</Rule>
        </Rules>
      </Section>
    </Page>
  ),
}

function SubmitDemo({ duration, label }: { duration: number; label: string }) {
  const [loading, setLoading] = useState(false)
  return (
    <div className="flex flex-col items-center gap-2">
      <Button
        variant="primary"
        size="lg"
        loading={loading}
        onClick={() => {
          setLoading(true)
          window.setTimeout(() => setLoading(false), duration)
        }}
      >
        提交
      </Button>
      <span className="text-caption text-faint-foreground">{label}</span>
    </div>
  )
}

export const 加载: Story = {
  render: () => (
    <Page title="加载" lead="loading 打开的瞬间就拦截重复点击；300ms 内完成的请求不显示 spinner，避免一闪；一旦显示，至少停留 400ms。">
      <Section title="点一下对比三种耗时">
        <Stage className="justify-center gap-10 py-12">
          <SubmitDemo duration={150} label="150ms：只有按压，没有 spinner" />
          <SubmitDemo duration={600} label="600ms：spinner 出现后停留到结束" />
          <SubmitDemo duration={2400} label="2.4s：文字淡出，宽度不变" />
        </Stage>
      </Section>
      <Section title="静态 loading">
        <Stage>
          <Button variant="primary" loading>
            保存中
          </Button>
          <Button variant="secondary" loading>
            同步
          </Button>
          <Button variant="ghost" loading size="sm">
            刷新
          </Button>
        </Stage>
      </Section>
    </Page>
  ),
}
