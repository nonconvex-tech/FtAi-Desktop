import type { Meta, StoryObj } from "@storybook/react-vite"
import { Page, Rule, Rules, Section, SpecRow, Stage } from "../docs/kit"
import { HoverCard, HoverCardContent, HoverCardTrigger } from "@ftai/design-system"

const meta = {
  title: "组件/悬停卡片 HoverCard",
} satisfies Meta

export default meta
type Story = StoryObj<typeof meta>

export const 规格: Story = {
  render: () => (
    <Page
      title="悬停卡片 HoverCard"
      lead="指针停在触发元素上时浮出的预览，可以移进卡片里阅读或点击。只是鼠标用户的补充：同样的信息要有别的入口。"
    >
      <Section title="示例" note="指针停在链接上约 0.7 秒出现，移开 0.3 秒后收起；移进卡片里不会收起。">
        <Stage>
          <HoverCard>
            <HoverCardTrigger href="#" className="text-control text-link underline-offset-4 hover:underline">
              季度复盘.md
            </HoverCardTrigger>
            <HoverCardContent>
              <div className="flex flex-col gap-1">
                <span className="font-medium text-foreground">季度复盘.md</span>
                <span className="text-small text-muted-foreground">上次修改 2 小时前 · 12 KB</span>
              </div>
            </HoverCardContent>
          </HoverCard>
        </Stage>
      </Section>

      <Section title="规格">
        <div className="rounded-lg border border-border bg-background px-6">
          <SpecRow name="外观" value="同弹出层 · 宽 256px · 内边距 12px">
            <span className="text-small text-muted-foreground">bg-popover、shadow-overlay、rounded-lg；个别卡片由调用方改宽度。</span>
          </SpecRow>
          <SpecRow name="动效" value="160ms ease-enter · 退场只淡出">
            <span className="text-small text-muted-foreground">从触发点长出来，同弹出层。</span>
          </SpecRow>
        </div>
      </Section>

      <Section title="使用规则">
        <Rules>
          <Rule>用来预览链接、人员、改动摘要这类「看一眼」的内容。</Rule>
          <Rule kind="dont">只有一行文字时用 Tooltip。</Rule>
          <Rule kind="dont">不要把唯一的操作入口放在悬停卡片里。</Rule>
        </Rules>
      </Section>
    </Page>
  ),
}
