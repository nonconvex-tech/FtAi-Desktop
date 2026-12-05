import type { Meta, StoryObj } from "@storybook/react-vite"
import { IconEye, IconEyeOff, IconSearch, IconX } from "@tabler/icons-react"
import { useState } from "react"
import { Page, Rule, Rules, Section, SpecRow, Stage } from "../docs/kit"
import { Button, IconButton, Input, Textarea, type InputSize } from "@ftai/design-system"

const meta = {
  title: "组件/输入框 Input",
  component: Input,
  args: { placeholder: "工作区名称", size: "md", invalid: false, disabled: false },
  argTypes: {
    size: { control: "inline-radio", options: ["xs", "sm", "md", "lg", "xl"] },
  },
} satisfies Meta<typeof Input>

export default meta
type Story = StoryObj<typeof meta>

/** 调参台：右侧面板改尺寸、错误、禁用。 */
export const 调参台: Story = {
  parameters: { layout: "centered" },
  render: (args) => <Input {...args} className="w-72" />,
}

const SIZES: { size: InputSize; px: number; use: string }[] = [
  { size: "xs", px: 24, use: "嵌在卡片行里、与 xs 按钮同一行的小输入" },
  { size: "sm", px: 28, use: "标题栏、工具条里的搜索与筛选" },
  { size: "md", px: 32, use: "默认：设置行、对话框、表单" },
  { size: "lg", px: 36, use: "登录、引导等只有一两个字段的页面" },
  { size: "xl", px: 40, use: "配对码这类单独成块、要一眼看清的字段" },
]

/** 无边框形态的示例：查找栏的边界由工具条给出，输入框自己不再画框 */
function FindBar() {
  return (
    <div className="flex w-80 items-center gap-1 rounded-lg border border-border bg-card p-1">
      <Input borderless size="sm" placeholder="在页面中查找" prefix={<IconSearch />} />
      <IconButton size="sm" label="关闭查找" icon={<IconX />} />
    </div>
  )
}

function SecretInput() {
  const [visible, setVisible] = useState(false)
  return (
    <Input
      type={visible ? "text" : "password"}
      defaultValue="sk-7f3a9c2e41b8"
      className="w-64"
      spellCheck={false}
      suffix={
        <IconButton
          size="xs"
          className="-mr-1"
          label={visible ? "隐藏 API Key" : "显示 API Key"}
          icon={visible ? <IconEyeOff /> : <IconEye />}
          onClick={() => setVisible((v) => !v)}
        />
      }
    />
  )
}

function ClearableInput() {
  const [value, setValue] = useState("持仓周报")
  return (
    <Input
      value={value}
      onChange={(event) => setValue(event.target.value)}
      placeholder="搜索会话"
      prefix={<IconSearch />}
      className="w-64"
      suffix={value && <IconButton size="xs" className="-mr-1" label="清除" icon={<IconX />} onClick={() => setValue("")} />}
    />
  )
}

export const 规格: Story = {
  render: () => (
    <Page
      title="输入框 Input"
      lead="8px 圆角、1px 描边、card 底色。指针移上去描边瞬时加深；聚焦时描边换成强调色并加 3px 柔光，鼠标点击也显示；出错时描边与柔光一起变红。"
    >
      <Section title="尺寸" note="五档与按钮、下拉选择同名同高：24 / 28 / 32 / 36 / 40px。同一行的控件取同一档。默认 md。">
        <div className="rounded-lg border border-border bg-background px-6">
          {SIZES.map(({ size, px, use }) => (
            <SpecRow key={size} name={size} value={`${px}px`}>
              <Input size={size} placeholder="搜索会话" prefix={<IconSearch />} className="w-56" />
              <Button size={size} variant="secondary">
                搜索
              </Button>
              <span className="text-small text-faint-foreground">{use}</span>
            </SpecRow>
          ))}
        </div>
      </Section>

      <Section title="状态" note="hover 与聚焦的变化都是瞬时的，没有过渡。聚焦态请点击或按 Tab 进入输入框查看。">
        <div className="rounded-lg border border-border bg-background px-6">
          <SpecRow name="默认" value="border-input">
            <Input placeholder="工作区名称" className="w-64" />
          </SpecRow>
          <SpecRow name="悬停" value="描边加深到 30%">
            <Input placeholder="指针移上来看描边" className="w-64" />
          </SpecRow>
          <SpecRow name="聚焦" value="强调色描边 + 3px 柔光">
            <Input placeholder="点击进入" className="w-64" />
          </SpecRow>
          <SpecRow name="已填写">
            <Input defaultValue="量化研究组" className="w-64" />
          </SpecRow>
          <SpecRow name="禁用" value="opacity 40%">
            <Input defaultValue="个人空间" disabled className="w-64" />
          </SpecRow>
          <SpecRow name="错误" value="border-destructive">
            <Input defaultValue="研究组/2026" invalid className="w-64" />
            <span className="text-small text-faint-foreground">错误文字由 Field 给出</span>
          </SpecRow>
        </div>
      </Section>

      <Section title="前缀与后缀" note="放图标、短文字或按钮。点在前后缀上也会把焦点交给输入框；后缀里的按钮照常响应点击。">
        <div className="rounded-lg border border-border bg-background px-6">
          <SpecRow name="图标">
            <Input placeholder="搜索会话" prefix={<IconSearch />} className="w-64" />
          </SpecRow>
          <SpecRow name="文字">
            <Input placeholder="api.example.com" prefix="https://" className="w-64" />
            <Input defaultValue="5000" inputMode="decimal" suffix="元" className="w-40" />
          </SpecRow>
          <SpecRow name="按钮" value="IconButton xs">
            <SecretInput />
            <ClearableInput />
          </SpecRow>
        </div>
      </Section>

      <Section
        title="无边框"
        note="borderless：没有描边、底色、hover 与聚焦柔光，描边位置留透明的 1px，几何与有边框的同档一致；错误态仍显示红色描边。只用在外层容器已经给出边界的地方，如工具条里的查找框、设置行里的数字框。"
      >
        <Stage className="items-start">
          <FindBar />
        </Stage>
      </Section>

      <Section title="多行 Textarea" note="外观、错误态与抖动同输入框。autoGrow 时随内容增高：rows 是最少行数，超过 maxRows 出现滚动条。">
        <div className="rounded-lg border border-border bg-background px-6">
          <SpecRow name="固定行数" value="rows=3">
            <Textarea placeholder="描述这个工作区的用途" className="w-80" />
          </SpecRow>
          <SpecRow name="自动增高" value="rows=2 maxRows=6">
            <Textarea autoGrow rows={2} maxRows={6} placeholder="给 Agent 的补充说明，回车换行" className="w-80" />
          </SpecRow>
          <SpecRow name="错误">
            <Textarea invalid defaultValue="每天收盘后" className="w-80" />
          </SpecRow>
        </div>
      </Section>

      <Section title="使用规则">
        <Rules>
          <Rule>输入框总配可见的标签，用 Field 包起来；占位符只放示例，不代替标签。</Rule>
          <Rule>宽度按内容给：名称、Key 这类长度可预期的内容不要撑满整行。</Rule>
          <Rule>同一行的输入框、下拉选择与按钮取同一档，高度才对得齐。</Rule>
          <Rule>无边框只用在外层容器已给出边界的地方；容器自己负责聚焦时的提示（如整条工具栏的描边）。</Rule>
          <Rule kind="dont">不要单独放无边框输入框：没有边界，用户看不出哪里可以输入。</Rule>
          <Rule kind="dont">不要给 hover、聚焦加过渡，也不要在聚焦时放大输入框。</Rule>
          <Rule kind="dont">不要在用户输入过程中抖动。抖动只跟在提交、确认这类明确动作之后。</Rule>
        </Rules>
      </Section>
    </Page>
  ),
}

function CreateDemo() {
  const [name, setName] = useState("")
  const [invalid, setInvalid] = useState(false)
  const [shakeKey, setShakeKey] = useState(0)
  const [created, setCreated] = useState<string | null>(null)

  const submit = () => {
    if (!name.trim()) {
      setInvalid(true)
      setShakeKey((k) => k + 1)
      return
    }
    setCreated(name.trim())
    setName("")
  }

  return (
    <div className="flex w-full flex-col gap-2">
      <form
        className="flex items-center gap-2"
        onSubmit={(event) => {
          event.preventDefault()
          submit()
        }}
      >
        <Input
          aria-label="工作区名称"
          placeholder="工作区名称"
          value={name}
          invalid={invalid}
          shakeKey={shakeKey}
          className="w-64"
          onChange={(event) => {
            setName(event.target.value)
            setInvalid(false)
            setCreated(null)
          }}
        />
        <Button type="submit" variant="primary">
          创建
        </Button>
      </form>
      <p className="text-small text-muted-foreground">
        {created ? `已创建「${created}」` : "空着点「创建」或按回车：输入框变红并抖一次，连续点会从头重播。"}
      </p>
    </div>
  )
}

export const 交互: Story = {
  render: () => (
    <Page
      title="交互"
      lead="抖动只在用户做了明确动作（提交、确认）之后出现，用来指出「就是这一项」。hover 与聚焦没有过渡，慢放也看不到过程，这是有意的。"
    >
      <Section
        title="提交时抖动"
        note="320ms · ease-move · 左右 4px、4px、2px、2px 递减。系统开启「减少动态效果」时换成一次 2px 红色描边闪烁。抖动时长写死在 --animate-shake，工具栏「动效 → 慢放 ×5」对它不起作用。"
      >
        <Stage className="py-10">
          <CreateDemo />
        </Stage>
      </Section>

      <Section title="多行自动增高" note="一行一行跟着内容长高，到 6 行后出现滚动条。高度变化不做动画：动画会让光标所在行在打字时上下漂。">
        <Stage className="py-10">
          <Textarea autoGrow rows={2} maxRows={6} placeholder="给 Agent 的补充说明，回车换行" className="max-w-md" />
        </Stage>
      </Section>

      <Section title="动效参数">
        <div className="rounded-lg border border-border bg-background px-6">
          <SpecRow name="抖动" value="320ms · ease-move">
            <span className="text-small text-muted-foreground">translateX ±4px → ±2px；减少动态效果时改为描边闪烁</span>
          </SpecRow>
          <SpecRow name="hover 描边" value="0ms">
            <span className="text-small text-muted-foreground">瞬时切换</span>
          </SpecRow>
          <SpecRow name="聚焦描边与柔光" value="0ms">
            <span className="text-small text-muted-foreground">瞬时出现，跟手</span>
          </SpecRow>
          <SpecRow name="多行增高" value="0ms">
            <span className="text-small text-muted-foreground">field-sizing: content，跟随内容</span>
          </SpecRow>
        </div>
      </Section>
    </Page>
  ),
}
