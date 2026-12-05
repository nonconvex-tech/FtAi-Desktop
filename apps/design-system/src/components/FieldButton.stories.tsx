import type { Meta, StoryObj } from "@storybook/react-vite"
import { IconCalendar, IconCheck, IconGitBranch } from "@tabler/icons-react"
import { useState } from "react"
import { Page, Rule, Rules, Section, SpecRow, Stage } from "../docs/kit"
import { FieldButton, Input, Popover, PopoverContent, PopoverTrigger, Select, type InputSize } from "@ftai/design-system"

const meta = {
  title: "组件/字段按钮 FieldButton",
  component: FieldButton,
  args: { children: "feature/settings-redesign", placeholder: "选择工作树", size: "md", disabled: false },
  argTypes: {
    size: { control: "inline-radio", options: ["xs", "sm", "md", "lg", "xl"] },
  },
} satisfies Meta<typeof FieldButton>

export default meta
type Story = StoryObj<typeof meta>

/** 调参台：清空 children 看占位样式。 */
export const 调参台: Story = {
  parameters: { layout: "centered" },
  render: (args) => (
    <div className="w-72">
      <FieldButton {...args} icon={<IconGitBranch />} />
    </div>
  ),
}

const BRANCHES = ["main", "feature/settings-redesign", "fix/rail-menu-jitter", "chore/sync-upstream"]

/** 点开是带搜索的列表：选项多、要过滤，用 Popover 自拼，触发器用 FieldButton */
function BranchPicker() {
  const [value, setValue] = useState<string>()
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState("")
  const shown = BRANCHES.filter((branch) => branch.includes(query))
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <FieldButton icon={<IconGitBranch />} placeholder="选择工作树" className="w-72">
          {value}
        </FieldButton>
      </PopoverTrigger>
      <PopoverContent align="start" className="flex w-72 flex-col gap-1 p-1">
        <Input size="sm" placeholder="搜索分支" value={query} onChange={(event) => setQuery(event.target.value)} autoFocus />
        <div className="flex flex-col">
          {shown.map((branch) => (
            <button
              key={branch}
              type="button"
              className="flex h-control-sm items-center gap-2 rounded-md px-2 text-control text-foreground hover:bg-hover"
              onClick={() => {
                setValue(branch)
                setOpen(false)
              }}
            >
              <span className="flex size-4 items-center justify-center">{branch === value && <IconCheck className="size-4" />}</span>
              <span className="truncate">{branch}</span>
            </button>
          ))}
        </div>
      </PopoverContent>
    </Popover>
  )
}

const SIZES: { size: InputSize; px: number }[] = [
  { size: "xs", px: 24 },
  { size: "sm", px: 28 },
  { size: "md", px: 32 },
  { size: "lg", px: 36 },
  { size: "xl", px: 40 },
]

export const 规格: Story = {
  render: () => (
    <Page
      title="字段按钮 FieldButton"
      lead="长得像输入框的按钮：点开是弹出层或菜单，用来选一个值。外观与 Input、Select 的触发器是同一份样式，五档同名同高；它是字段不是按钮，没有按压缩放，悬停只加深描边。"
    >
      <Section title="与输入框、下拉选择并排" note="同一行的三种字段高度、描边、底色完全一致。">
        <div className="rounded-lg border border-border bg-background px-6">
          {SIZES.map(({ size, px }) => (
            <SpecRow key={size} name={size} value={`${px}px`}>
              <Input size={size} placeholder="名称" className="w-40" />
              <Select size={size} options={[{ value: "a", label: "每天" }]} value="a" className="w-32" />
              <FieldButton size={size} icon={<IconCalendar />} className="w-44">
                12 月 5 日
              </FieldButton>
            </SpecRow>
          ))}
        </div>
      </Section>

      <Section title="无边框" note="嵌进设置行这类外层已给出边界的地方，与 Input、Select 的 borderless 同用法：没有描边与底色，悬停出现浅底，键盘聚焦有焦点框。">
        <Stage className="justify-center py-10">
          <div className="flex w-[420px] flex-col divide-y divide-border rounded-lg border border-border bg-card">
            <div className="flex items-center justify-between px-4 py-2">
              <span className="text-body text-foreground">重复</span>
              <Select borderless size="sm" options={[{ value: "week", label: "每周" }]} value="week" className="w-32 justify-end gap-2" />
            </div>
            <div className="flex items-center justify-between px-4 py-2">
              <span className="text-body text-foreground">每周几</span>
              <FieldButton borderless size="sm" className="w-32 text-right">
                周一、周三
              </FieldButton>
            </div>
          </div>
        </Stage>
      </Section>

      <Section title="点开是带搜索的列表" note="选项多、要过滤时用 Popover 自拼列表，触发器用 FieldButton。没选时显示占位文字。">
        <Stage className="justify-center py-10">
          <BranchPicker />
        </Stage>
      </Section>

      <Section title="使用规则">
        <Rules>
          <Rule>选项是一张简单列表时用 Select；要搜索、分组、日期这类 Select 放不下的选择才用 FieldButton 加 Popover 或 DropdownMenu。</Rule>
          <Rule>值写在 children 里，没有值时传 placeholder；宽度由调用方写 w-*，默认占满容器。</Rule>
          <Rule kind="dont">不要拿 Button 加描边、去圆角来模拟输入框，也不要把 FieldButton 当普通操作按钮用。</Rule>
        </Rules>
      </Section>
    </Page>
  ),
}
