import type { Meta, StoryObj } from "@storybook/react-vite"
import { useState } from "react"
import { Page, Rule, Rules, Section, SpecRow } from "../docs/kit"
import { Slider } from "@ftai/design-system"

const meta = {
  title: "组件/滑块 Slider",
} satisfies Meta

export default meta
type Story = StoryObj<typeof meta>

function Volume() {
  const [value, setValue] = useState([60])
  return (
    <div className="flex w-56 items-center gap-3">
      <Slider value={value} onValueChange={setValue} max={100} step={1} aria-label="音量" />
      <span className="num w-8 text-right text-small text-muted-foreground">{value[0]}</span>
    </div>
  )
}

export const 规格: Story = {
  render: () => (
    <Page title="滑块 Slider" lead="在连续范围里取值，如媒体的播放进度与音量。拖动时数值即时变化；要精确输入数字时配一个输入框。">
      <Section title="状态">
        <div className="rounded-lg border border-border bg-background px-6">
          <SpecRow name="默认" value="轨道 4px · 滑块 12px">
            <Volume />
          </SpecRow>
          <SpecRow name="悬停" value="滑块放大到 110%">
            <span className="text-small text-faint-foreground">只有 transform 过渡</span>
          </SpecRow>
          <SpecRow name="聚焦" value="统一焦点框">
            <span className="text-small text-faint-foreground">按 Tab 到滑块，方向键调整</span>
          </SpecRow>
          <SpecRow name="禁用" value="opacity 40%">
            <div className="w-56">
              <Slider defaultValue={[30]} disabled aria-label="音量" />
            </div>
          </SpecRow>
        </div>
      </Section>

      <Section title="使用规则">
        <Rules>
          <Rule>给滑块 aria-label；旁边显示当前值时数字用等宽数字。</Rule>
          <Rule kind="dont">不要用滑块选几个离散选项，那是分段控件或下拉选择。</Rule>
        </Rules>
      </Section>
    </Page>
  ),
}
