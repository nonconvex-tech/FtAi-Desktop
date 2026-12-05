import type { Meta, StoryObj } from "@storybook/react-vite"
import { IconChevronDown, IconExternalLink } from "@tabler/icons-react"
import { Page, Rule, Rules, Section, SpecRow } from "../docs/kit"
import { Button, ButtonGroup, DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger, type ButtonVariant } from "@ftai/design-system"

const meta = {
  title: "组件/按钮组 ButtonGroup",
  component: ButtonGroup,
} satisfies Meta<typeof ButtonGroup>

export default meta
type Story = StoryObj<typeof meta>

/** 分裂按钮：主操作 + 打开更多选项的箭头段 */
function SplitButton({ variant }: { variant: ButtonVariant }) {
  return (
    <ButtonGroup aria-label="打开方式">
      <Button variant={variant} size="sm" icon={<IconExternalLink />}>
        在 VS Code 中打开
      </Button>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button variant={variant} size="sm" aria-label="选择其他打开方式" className="w-5 px-0">
            <IconChevronDown />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end">
          <DropdownMenuItem>在 Cursor 中打开</DropdownMenuItem>
          <DropdownMenuItem>在访达中显示</DropdownMenuItem>
          <DropdownMenuItem>在终端中打开</DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </ButtonGroup>
  )
}

export const 规格: Story = {
  render: () => (
    <Page
      title="按钮组 ButtonGroup"
      lead="把相邻的按钮连成一体，最常见的是分裂按钮：主操作加一个打开更多选项的箭头段。接缝一侧去掉圆角、画一条分隔线，组内按钮按下不缩放，调用方不写圆角与描边。"
    >
      <Section title="分裂按钮" note="两段用同一个 variant 与 size；箭头段 20px 宽，各有自己的可访问名称与焦点。">
        <div className="rounded-lg border border-border bg-background px-6">
          {(["outline", "secondary", "primary"] as const).map((variant) => (
            <SpecRow key={variant} name={variant} value="sm">
              <SplitButton variant={variant} />
            </SpecRow>
          ))}
        </div>
      </Section>

      <Section title="使用规则">
        <Rules>
          <Rule>组内按钮用同一个 variant 与 size，传 aria-label 说明这一组是什么。</Rule>
          <Rule>箭头段是 Button 加 w-5 px-0，图标随档位；它打开的是菜单，按下同样不缩放。</Rule>
          <Rule kind="dont">不要在按钮上写 rounded-l-none、border 之类拼接缝；并排但互不相干的按钮用普通间距，不进按钮组。</Rule>
        </Rules>
      </Section>
    </Page>
  ),
}
