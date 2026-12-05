import type { Meta, StoryObj } from "@storybook/react-vite"
import { useState } from "react"
import { Page, Rule, Rules, Section, SpecRow, Stage } from "../docs/kit"
import { NumberField, type InputSize, type NumberFieldProps } from "@ftai/design-system"

const meta = {
  title: "组件/数字输入框 NumberField",
  component: NumberField,
  args: { value: 20, min: 1, max: 500, step: 1, size: "md", disabled: false, onValueChange: () => {} },
  argTypes: {
    size: { control: "inline-radio", options: ["xs", "sm", "md", "lg", "xl"] },
  },
} satisfies Meta<typeof NumberField>

export default meta
type Story = StoryObj<typeof meta>

/** 受控示例：组件只在提交时回调，这里把提交的值存起来并显示 */
function Controlled({ initial, ...props }: Omit<NumberFieldProps, "value" | "onValueChange"> & { initial: number }) {
  const [value, setValue] = useState(initial)
  return <NumberField {...props} value={value} onValueChange={setValue} />
}

/** 调参台：右侧面板改上下限、步长、尺寸；下方显示最近一次提交的值。 */
export const 调参台: Story = {
  parameters: { layout: "centered" },
  render: function Render(args) {
    const [value, setValue] = useState(args.value)
    return (
      <div className="flex flex-col items-center gap-3">
        <NumberField {...args} value={value} onValueChange={setValue} className="w-28" aria-label="保留数量" />
        <span className="num text-small text-faint-foreground">已提交：{value}</span>
      </div>
    )
  },
}

const SIZES: { size: InputSize; px: number }[] = [
  { size: "xs", px: 24 },
  { size: "sm", px: 28 },
  { size: "md", px: 32 },
  { size: "lg", px: 36 },
  { size: "xl", px: 40 },
]

export const 规格: Story = {
  args: { value: 0 },
  render: () => (
    <Page
      title="数字输入框 NumberField"
      lead="输入框加一对步进键。输入过程中只改草稿，失焦或回车时才提交给调用方；提交的值已经收到上下限、对齐步长，调用方不用再各自兜底。"
    >
      <Section title="尺寸" note="五档与输入框、按钮同名同高。步进键竖排在后缀里，悬停或聚焦输入框时出现，位置一直占着。">
        <div className="rounded-lg border border-border bg-background px-6">
          {SIZES.map(({ size, px }) => (
            <SpecRow key={size} name={size} value={`${px}px`}>
              <Controlled initial={20} min={1} max={500} size={size} className="w-28" aria-label="保留数量" />
            </SpecRow>
          ))}
        </div>
      </Section>

      <Section title="提交与校正" note="试试：清空后失焦（回到原值）、输入 900 后回车（收到 500）、按住 ↑、按 PageUp、按 Home / End。">
        <div className="rounded-lg border border-border bg-background px-6">
          <SpecRow name="整数" value="min 1 · max 500">
            <Controlled initial={20} min={1} max={500} className="w-28" aria-label="保留数量" />
            <span className="text-small text-faint-foreground">只能键入数字；到边界时对应的步进键禁用</span>
          </SpecRow>
          <SpecRow name="小数" value="step 0.5 · min 0">
            <Controlled initial={1.5} min={0} max={10} step={0.5} className="w-28" aria-label="间隔秒数" />
            <span className="text-small text-faint-foreground">允许小数点，提交时对齐到 0.5</span>
          </SpecRow>
          <SpecRow name="可为负" value="min -12 · max 12">
            <Controlled initial={0} min={-12} max={12} className="w-28" aria-label="时区偏移" />
            <span className="text-small text-faint-foreground">min 小于 0 时允许负号</span>
          </SpecRow>
          <SpecRow name="禁用" value="disabled">
            <Controlled initial={20} min={1} max={500} disabled className="w-28" aria-label="保留数量" />
            <span className="text-small text-faint-foreground">禁用时不显示步进键</span>
          </SpecRow>
        </div>
      </Section>

      <Section title="嵌在一句话里" note="外层已经给出边界时用 borderless：设置行里「每 30 分钟」这类数字，单位写在输入框外面。">
        <Stage className="justify-center py-10">
          <div className="flex w-[420px] items-center justify-between rounded-lg border border-border bg-card px-4 py-3">
            <span className="text-body text-foreground">重复间隔</span>
            <span className="flex items-center gap-1 text-body text-foreground">
              每
              <Controlled initial={30} min={1} max={1440} borderless size="sm" className="w-20 text-right" aria-label="间隔分钟数" />
              分钟
            </span>
          </div>
        </Stage>
      </Section>

      <Section title="键盘">
        <Rules>
          <Rule>↑ / ↓ 加减一个步长，PageUp / PageDown 加减十个，Home / End 跳到下限 / 上限，都立即提交。</Rule>
          <Rule>回车只提交数值，不提交外层表单；不响应滚轮，滚动页面时不会误改。</Rule>
          <Rule>步进键不进 Tab 顺序（方向键已能改值），点击时焦点留在输入框里。读屏按 spinbutton 读出当前值与上下限。</Rule>
        </Rules>
      </Section>

      <Section title="使用规则">
        <Rules>
          <Rule>数值设置一律用 NumberField，不用 type=&quot;number&quot; 的 Input 再自己拼步进键。</Rule>
          <Rule>上下限与步长写在组件上，这样「收到边界」的行为在各处一致；不要在 onValueChange 里再自己钳位。</Rule>
          <Rule kind="dont">不要在每次键入时保存：组件只在提交时回调，半截的数字不会交出来。</Rule>
        </Rules>
      </Section>
    </Page>
  ),
}
