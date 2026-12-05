import type { Meta, StoryObj } from "@storybook/react-vite"
import { IconArrowUp, IconCopy, IconDots, IconPlus, IconTrash, IconX } from "@tabler/icons-react"
import { useState } from "react"
import { Page, Rule, Rules, Section, SpecRow, Stage } from "../docs/kit"
import { Button, IconButton, type ButtonSize, type ButtonVariant } from "@ftai/design-system"

const meta = {
  title: "组件/按钮 Button",
  component: Button,
  args: { children: "保存更改", variant: "primary", size: "md", loading: false, disabled: false },
  argTypes: {
    variant: { control: "inline-radio", options: ["primary", "secondary", "outline", "ghost", "destructive", "destructive-ghost", "link"] },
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
  { variant: "ghost", label: "幽灵", use: "工具栏、列表行内、标题栏" },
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
    <Page title="按钮 Button" lead="胶囊形，七种变体、五档高度。hover 瞬时变色；按下再深一档并缩到 97%，松开弹回；键盘聚焦显示 2px 强调色外框。">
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

      <Section title="使用规则">
        <Rules>
          <Rule>纯图标按钮用 IconButton，label 必填，同时配同文案的 Tooltip。</Rule>
          <Rule>异步操作传 loading：点击立即被拦截，超过 300ms 才出现 spinner，按钮宽度不变。</Rule>
          <Rule kind="dont">不要给 hover 变色加过渡，也不要在 hover 时位移或放大。</Rule>
          <Rule kind="dont">不要手写 &lt;button&gt; 重做一套按压效果；行与卡片的点击用列表行组件。</Rule>
        </Rules>
      </Section>
    </Page>
  ),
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
