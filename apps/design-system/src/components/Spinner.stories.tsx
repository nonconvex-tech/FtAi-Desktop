import type { Meta, StoryObj } from "@storybook/react-vite"
import { Button, Spinner } from "@ftai/design-system"
import { Page, Rule, Rules, Section, SpecRow, Stage } from "../docs/kit"

const meta = {
  title: "组件/转圈 Spinner",
  component: Spinner,
  args: { size: "md" },
  argTypes: {
    size: { control: "inline-radio", options: ["xs", "sm", "md", "lg"] },
  },
} satisfies Meta<typeof Spinner>

export default meta
type Story = StoryObj<typeof meta>

export const 演示: Story = {}

const SIZES = [
  { size: "xs", px: 12, use: "24px 按钮、徽标里" },
  { size: "sm", px: 14, use: "28 / 32px 按钮、列表行内" },
  { size: "md", px: 16, use: "默认：36 / 40px 按钮、正文旁" },
  { size: "lg", px: 20, use: "面板中央的等待" },
] as const

export const 规格: Story = {
  render: () => (
    <Page
      title="转圈 Spinner"
      lead="270° 弧线加一圈淡色底环，0.8s 一圈，线性匀速。颜色跟随 currentColor，放在任何控件里都与文字同色。系统开启「减少动态效果」时放慢到 1.6s 一圈，不停下：停住的转圈读起来像卡死。"
    >
      <Section title="尺寸" note="线宽固定 1.5（16px 视框），小尺寸也看得清。">
        <div className="rounded-lg border border-border bg-background px-6">
          {SIZES.map(({ size, px, use }) => (
            <SpecRow key={size} name={size} value={`${px}px · ${use}`}>
              <Spinner size={size} />
              <span className="text-link">
                <Spinner size={size} />
              </span>
              <span className="text-muted-foreground">
                <Spinner size={size} />
              </span>
            </SpecRow>
          ))}
        </div>
      </Section>

      <Section title="在按钮里" note="按钮的 loading 自带转圈：300ms 后出现，至少停留 400ms，文字淡出但宽度不变。不要在按钮里自己放 Spinner。">
        <Stage className="gap-3">
          <Button variant="primary" loading>
            保存更改
          </Button>
          <Button variant="secondary" loading>
            重新加载
          </Button>
          <Button variant="ghost" size="sm" loading>
            刷新
          </Button>
        </Stage>
      </Section>

      <Section title="使用规则">
        <Rules>
          <Rule>单独使用时给 label，作为读屏文字（role=status）；放在已有 aria-busy 的容器里时不给。</Rule>
          <Rule>等待超过 300ms 才显示，显示后至少 400ms；按钮用 loading，首次加载整块内容用 Pending 配骨架。</Rule>
          <Rule kind="dont">不要用 animate-spin 转一个普通图标代替 Spinner。</Rule>
          <Rule kind="dont">不要在骨架上再叠转圈，二选一。</Rule>
        </Rules>
      </Section>
    </Page>
  ),
}
