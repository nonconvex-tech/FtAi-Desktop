import type { Meta, StoryObj } from "@storybook/react-vite"
import { Page, Rule, Rules, Section, SpecRow } from "../docs/kit"
import { ScrollArea } from "@ftai/design-system"

const meta = {
  title: "组件/滚动区域 ScrollArea",
} satisfies Meta

export default meta
type Story = StoryObj<typeof meta>

const ROWS = Array.from({ length: 30 }, (_, index) => `会话 ${index + 1}`)

export const 规格: Story = {
  render: () => (
    <Page
      title="滚动区域 ScrollArea"
      lead="覆盖式滚动条：原生滚动条隐藏，轨道浮在内容上、不占布局宽度。指针进入且该方向溢出时出现，离开 0.6 秒后隐藏。滚动仍由浏览器处理。"
    >
      <Section title="示例" note="把指针移进列表查看滚动条；拖动滑块或点击轨道都能滚动。">
        <ScrollArea className="h-56 w-64 rounded-lg border border-border bg-background">
          <div className="flex flex-col p-1">
            {ROWS.map((row) => (
              <div key={row} className="flex h-control-md items-center rounded-md px-2.5 text-control text-foreground hover:bg-hover">
                {row}
              </div>
            ))}
          </div>
        </ScrollArea>
      </Section>

      <Section title="规格">
        <div className="rounded-lg border border-border bg-background px-6">
          <SpecRow name="方向" value="scrollbars：vertical（默认）· horizontal · both">
            <span className="text-small text-muted-foreground">没有滚动条的方向不滚动。</span>
          </SpecRow>
          <SpecRow name="滑块" value="至少 18px">
            <span className="text-small text-muted-foreground">位置在可滚动范围与轨道之间线性映射。</span>
          </SpecRow>
          <SpecRow name="视口" value="viewportRef · viewportClassName">
            <span className="text-small text-muted-foreground">要读写滚动位置、观察尺寸或给视口加焦点框时用。</span>
          </SpecRow>
        </div>
      </Section>

      <Section title="使用规则">
        <Rules>
          <Rule>侧栏、面板、列表这类固定高度的区域用它，滚动条不挤占内容宽度。</Rule>
          <Rule kind="dont">整页滚动不用它，交给页面自己。</Rule>
        </Rules>
      </Section>
    </Page>
  ),
}
