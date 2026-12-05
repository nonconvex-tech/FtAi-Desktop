import type { Meta, StoryObj } from "@storybook/react-vite"
import { useState } from "react"
import { Page, Rule, Rules, Section, SpecRow } from "../docs/kit"
import { Select, type SelectSize } from "@ftai/design-system"

const meta = {
  title: "组件/下拉选择 Select",
} satisfies Meta

export default meta
type Story = StoryObj<typeof meta>

const PERIODS = [
  { value: "day", label: "日 K" },
  { value: "week", label: "周 K" },
  { value: "month", label: "月 K" },
]

const SIZES: { size: SelectSize; height: string; use: string }[] = [
  { size: "xs", height: "24px", use: "嵌在卡片行里的小选择" },
  { size: "sm", height: "28px", use: "工具栏、密集列表" },
  { size: "md", height: "32px", use: "默认：设置行、表单" },
  { size: "lg", height: "36px", use: "与 lg 输入框同一行" },
  { size: "xl", height: "40px", use: "与 xl 输入框同一行" },
]

function Controlled({ size }: { size: SelectSize }) {
  const [value, setValue] = useState("week")
  return <Select size={size} options={PERIODS} value={value} onValueChange={setValue} className="w-40" aria-label="K 线周期" />
}

export const 规格: Story = {
  render: () => (
    <Page
      title="下拉选择 Select"
      lead="从一组固定选项里选一个。触发器与输入框同一套外框与聚焦光晕，列表与菜单同一套外观；选项少于 5 个、又要一眼看全时改用分段控件。"
    >
      <Section title="尺寸" note="五档与输入框、按钮同名同高：24 / 28 / 32 / 36 / 40px。同一行的控件取同一档，默认 md。">
        <div className="rounded-lg border border-border bg-background px-6">
          {SIZES.map(({ size, height, use }) => (
            <SpecRow key={size} name={size} value={height}>
              <Controlled size={size} />
              <span className="text-small text-faint-foreground">{use}</span>
            </SpecRow>
          ))}
        </div>
      </Section>

      <Section title="状态">
        <div className="rounded-lg border border-border bg-background px-6">
          <SpecRow name="占位" value="faint-foreground">
            <Select options={PERIODS} placeholder="选择周期" className="w-40" aria-label="K 线周期" />
          </SpecRow>
          <SpecRow name="禁用" value="opacity 40%">
            <Select options={PERIODS} defaultValue="day" disabled className="w-40" aria-label="K 线周期" />
          </SpecRow>
          <SpecRow name="聚焦" value="聚焦光晕，同输入框">
            <span className="text-small text-faint-foreground">按 Tab 到上面任一触发器查看</span>
          </SpecRow>
          <SpecRow name="列表" value="最高 288px · 当前项打勾">
            <span className="text-small text-faint-foreground">打开时聚焦当前项；上下键移动不循环，回车选中，Esc 关闭；输入首字母跳到匹配项</span>
          </SpecRow>
        </div>
      </Section>

      <Section title="使用规则">
        <Rules>
          <Rule>选项文字写短名词（「周 K」），不写完整句子。</Rule>
          <Rule>和同一行的输入框、按钮取同一档。</Rule>
          <Rule>没有合适的默认值时给占位文字，说要选什么。</Rule>
          <Rule kind="dont">不要用下拉选择触发操作，那是菜单。</Rule>
          <Rule kind="dont">选项需要搜索或多选时不用它。</Rule>
        </Rules>
      </Section>
    </Page>
  ),
}
