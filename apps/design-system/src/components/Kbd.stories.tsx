import type { Meta, StoryObj } from "@storybook/react-vite"
import { IconMessagePlus, IconSearch, IconSettings, IconTerminal2 } from "@tabler/icons-react"
import { useState, type KeyboardEvent, type ReactNode } from "react"
import { Page, Rule, Rules, Section, SpecRow, Stage } from "../docs/kit"
import { Kbd } from "@ftai/design-system"

const meta = {
  title: "组件/快捷键 Kbd",
  component: Kbd,
  args: { keys: ["mod", "k"] },
} satisfies Meta<typeof Kbd>

export default meta
type Story = StoryObj<typeof meta>

function MenuItem({ icon, label, keys }: { icon: ReactNode; label: string; keys: string[] }) {
  return (
    <div className="flex h-control-sm items-center gap-2 rounded-md px-2 text-control text-foreground hover:bg-hover [&_svg]:size-4 [&_svg]:text-muted-foreground">
      {icon}
      <span className="flex-1">{label}</span>
      <Kbd keys={keys} />
    </div>
  )
}

export const 规格: Story = {
  render: () => (
    <Page
      title="快捷键 Kbd"
      lead="提示快捷键的小方块：20px 高，4px 圆角，surface 底配一圈描边，等宽 11px 字。组合键每个键一块，键之间 2px。"
    >
      <Section title="单键" note="键名传小写的语义名，按平台换成显示文字：macOS 用符号，Windows / Linux 用 Ctrl、Alt、Shift、Enter 这类英文词；单个字符转大写，F5 这类原样显示。">
        <div className="rounded-lg border border-border bg-background px-6">
          <SpecRow name="修饰键" value="mod · ctrl · alt · shift">
            <Kbd keys="mod" />
            <Kbd keys="ctrl" />
            <Kbd keys="alt" />
            <Kbd keys="shift" />
          </SpecRow>
          <SpecRow name="功能键" value="enter · esc · tab · backspace · space">
            <Kbd keys="enter" />
            <Kbd keys="esc" />
            <Kbd keys="tab" />
            <Kbd keys="backspace" />
            <Kbd keys="space" />
          </SpecRow>
          <SpecRow name="方向键" value="up · down · left · right">
            <Kbd keys="up" />
            <Kbd keys="down" />
            <Kbd keys="left" />
            <Kbd keys="right" />
          </SpecRow>
          <SpecRow name="字符" value="k · / · F5">
            <Kbd keys="k" />
            <Kbd keys="/" />
            <Kbd keys="F5" />
          </SpecRow>
        </div>
      </Section>

      <Section title="组合键" note="修饰键按平台的固定顺序排列：macOS 是 ⌃ ⌥ ⇧ ⌘，Windows / Linux 是 Ctrl → Alt → Shift，传入顺序不影响显示。">
        <div className="rounded-lg border border-border bg-background px-6">
          <SpecRow name='["mod", "k"]'>
            <Kbd keys={["mod", "k"]} />
            <span className="text-small text-faint-foreground">命令面板</span>
          </SpecRow>
          <SpecRow name='["shift", "mod", "p"]' value="macOS 上排成 ⇧⌘P">
            <Kbd keys={["shift", "mod", "p"]} />
            <span className="text-small text-faint-foreground">切换模型</span>
          </SpecRow>
          <SpecRow name='["mod", "alt", "i"]' value="macOS 上排成 ⌥⌘I">
            <Kbd keys={["mod", "alt", "i"]} />
            <span className="text-small text-faint-foreground">开发者工具</span>
          </SpecRow>
          <SpecRow name='["mod", "enter"]'>
            <Kbd keys={["mod", "enter"]} />
            <span className="text-small text-faint-foreground">换行模式下发送</span>
          </SpecRow>
        </div>
      </Section>

      <Section title="放在哪里" note="菜单项右侧、Tooltip 文字后、说明句子里。Kbd 自身不响应点击。">
        <Stage className="items-start gap-8">
          <div className="flex w-60 flex-col rounded-lg bg-popover p-1 shadow-overlay">
            <MenuItem icon={<IconMessagePlus />} label="新建对话" keys={["mod", "n"]} />
            <MenuItem icon={<IconSearch />} label="搜索会话" keys={["mod", "k"]} />
            <MenuItem icon={<IconTerminal2 />} label="打开终端" keys={["ctrl", "`"]} />
            <MenuItem icon={<IconSettings />} label="设置" keys={["mod", ","]} />
          </div>
          <div className="flex flex-col gap-4">
            <div className="inline-flex w-fit items-center gap-2 rounded-md bg-popover px-2 py-1 text-small text-foreground shadow-overlay">
              新建对话
              <Kbd keys={["mod", "n"]} />
            </div>
            <p className="text-body text-foreground">
              按 <Kbd keys={["mod", "k"]} /> 打开命令面板，<Kbd keys="esc" /> 关闭。
            </p>
          </div>
        </Stage>
      </Section>

      <Section title="使用规则">
        <Rules>
          <Rule>mod 是平台主修饰键：macOS 显示 ⌘，Windows / Linux 显示 Ctrl。也认键盘事件的 key 小写（arrowup、escape），应用存的组合键按 + 拆开就能传。</Rule>
          <Rule>写语义键名（mod、enter），不要直接写 ⌘、↩：换平台时只改一张表。</Rule>
          <Rule kind="dont">不要在按钮文字里拼快捷键；放进 Tooltip 或菜单右侧。</Rule>
          <Rule kind="dont">不要用 Kbd 表示普通的代码或文件名，那是 code 的活。</Rule>
        </Rules>
      </Section>
    </Page>
  ),
}

const NAMED_KEYS: Record<string, string> = {
  Enter: "enter",
  Escape: "esc",
  Backspace: "backspace",
  Delete: "delete",
  " ": "space",
  ArrowUp: "up",
  ArrowDown: "down",
  ArrowLeft: "left",
  ArrowRight: "right",
}

// 字母和数字取 code：按住 ⌥ 时 key 会变成 ˚、¬ 这类替代字符
function mainKey(event: KeyboardEvent) {
  if (/^Key[A-Z]$/.test(event.code)) return event.code.slice(3)
  if (/^Digit\d$/.test(event.code)) return event.code.slice(5)
  return NAMED_KEYS[event.key] ?? event.key
}

function KeyEcho() {
  const [keys, setKeys] = useState<string[] | null>(null)
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    // 单按修饰键时先不更新，等主键一起来；不带修饰的 Tab 放行，键盘用户要能离开这块区域
    if (["Meta", "Control", "Alt", "Shift"].includes(event.key)) return
    if (event.key === "Tab" && !event.metaKey && !event.ctrlKey && !event.altKey) return
    event.preventDefault()
    const combo: string[] = []
    if (event.ctrlKey) combo.push("ctrl")
    if (event.altKey) combo.push("alt")
    if (event.shiftKey) combo.push("shift")
    if (event.metaKey) combo.push("mod")
    combo.push(mainKey(event))
    setKeys(combo)
  }
  return (
    <div
      tabIndex={0}
      onKeyDown={onKeyDown}
      className="flex h-32 w-full flex-col items-center justify-center gap-3 rounded-lg border border-dashed border-border-strong bg-surface focus-ring"
    >
      {keys ? (
        <>
          <Kbd keys={keys} />
          <span className="font-mono text-caption text-faint-foreground">{JSON.stringify(keys)}</span>
        </>
      ) : (
        <span className="text-small text-muted-foreground">点这里，然后按任意组合键</span>
      )}
    </div>
  )
}

export const 交互: Story = {
  render: () => (
    <Page title="试一下" lead="聚焦下面的区域后按组合键，看它会被渲染成什么。浏览器保留的快捷键（如 ⌘W）收不到。">
      <Section title="按键回显" note="修饰键单独按下时不显示，等主键一起出现；显示顺序始终是 ⌃ ⌥ ⇧ ⌘。">
        <KeyEcho />
      </Section>
    </Page>
  ),
}
