import type { Meta, StoryObj } from "@storybook/react-vite"
import { IconFileCode, IconMessage, IconQuote, IconTarget } from "@tabler/icons-react"
import { useState } from "react"
import { Page, Rule, Rules, Section, SpecRow, Stage } from "../docs/kit"
import { Badge, Button, Chip, HoverCard, HoverCardContent, HoverCardTrigger, Tooltip } from "@ftai/design-system"

const meta = {
  title: "组件/芯片 Chip",
  component: Chip,
  args: { children: "3 条批注" },
} satisfies Meta<typeof Chip>

export default meta
type Story = StoryObj<typeof meta>

/** 调参台：改标签文字看截断。 */
export const 调参台: Story = {
  parameters: { layout: "centered" },
  render: (args) => <Chip icon={<IconMessage />} onRemove={() => {}} removeLabel="移除批注" className="max-w-60">{args.children}</Chip>,
}

/** 输入框草稿里的一排引用：移除后从列表里拿掉 */
function DraftChips() {
  const initial = [
    { id: "annotations", icon: <IconMessage />, label: "3 条批注" },
    { id: "selection", icon: <IconFileCode />, label: "2 处文件选区" },
    { id: "quote", icon: <IconQuote />, label: "「断线后按指数退避重连，最多五次」" },
    { id: "goal", icon: <IconTarget />, label: "目标" },
  ]
  const [chips, setChips] = useState(initial)
  return (
    <div className="flex w-[480px] flex-col gap-2 rounded-xl border border-border bg-card p-2">
      <div className="flex flex-wrap gap-1.5">
        {chips.map((chip) => (
          <Chip
            key={chip.id}
            icon={chip.icon}
            className="max-w-56"
            onRemove={() => setChips((list) => list.filter((item) => item.id !== chip.id))}
            removeLabel={`移除${chip.label}`}
          >
            {chip.label}
          </Chip>
        ))}
        {!chips.length && (
          <Button variant="link" size="xs" onClick={() => setChips(initial)}>
            恢复示例
          </Button>
        )}
      </div>
      <div className="px-1.5 pb-1 text-body text-faint-foreground">给 FtAi 发消息…</div>
    </div>
  )
}

export const 规格: Story = {
  render: () => (
    <Page
      title="芯片 Chip"
      lead="用户附加上去的一个对象：输入框草稿里的引用、选区、目标，可以移除。28px 高的胶囊，muted 底、12px 文字，标签一行截断。只读的状态用徽标 Badge，不用芯片。"
    >
      <Section title="形态" note="移除键只在传了 onRemove 时出现，常驻在末尾、宽度一直占着，芯片不会忽宽忽窄。移除键是 IconButton 的 inline 档：外观 20px，点击区域 24px。">
        <div className="rounded-lg border border-border bg-background px-6">
          <SpecRow name="只读" value="children">
            <Chip>3 条批注</Chip>
            <Chip icon={<IconMessage />}>3 条批注</Chip>
            <span className="text-small text-faint-foreground">已发送的消息里展示引用了什么</span>
          </SpecRow>
          <SpecRow name="可移除" value="onRemove · removeLabel">
            <Chip onRemove={() => {}} removeLabel="移除目标">
              目标
            </Chip>
            <Chip icon={<IconTarget />} onRemove={() => {}} removeLabel="移除目标">
              目标
            </Chip>
            <span className="text-small text-faint-foreground">输入框草稿里，发送前可以拿掉</span>
          </SpecRow>
          <SpecRow name="截断" value="className=&quot;max-w-*&quot;">
            <Chip icon={<IconQuote />} className="max-w-48" onRemove={() => {}} removeLabel="移除引用">
              「断线后按指数退避重连，最多五次，每次间隔翻倍」
            </Chip>
            <span className="text-small text-faint-foreground">标签一行截断，悬停用提示看全文</span>
          </SpecRow>
        </div>
      </Section>

      <Section title="在输入框里" note="点 × 或聚焦芯片后按 Backspace / Delete 移除。">
        <Stage className="justify-center py-10">
          <DraftChips />
        </Stage>
      </Section>

      <Section
        title="悬停看详情"
        note="芯片本体不可点、没有 hover。要看详情时把 Tooltip 或 HoverCardTrigger 套在芯片上，并传 tabIndex={0} 让键盘也能聚焦；提示挂在芯片本体上，不含移除键，两者互不干扰。"
      >
        <Stage className="justify-center gap-4 py-10">
          <Tooltip content="断线后按指数退避重连，最多五次，每次间隔翻倍，五次都失败后提示用户检查网络。">
            <Chip tabIndex={0} icon={<IconQuote />} className="max-w-48" onRemove={() => {}} removeLabel="移除引用">
              「断线后按指数退避重连，最多五次」
            </Chip>
          </Tooltip>
          <HoverCard>
            <HoverCardTrigger asChild>
              <Chip tabIndex={0} icon={<IconMessage />} onRemove={() => {}} removeLabel="移除 3 条批注">
                3 条批注
              </Chip>
            </HoverCardTrigger>
            <HoverCardContent side="top" align="start" className="flex flex-col gap-1 text-small">
              <span>第 2 段：语气太硬，改得客气些</span>
              <span>第 5 段：补一个具体的例子</span>
              <span>结尾：删掉最后一句</span>
            </HoverCardContent>
          </HoverCard>
        </Stage>
      </Section>

      <Section title="芯片与徽标" note="芯片是用户放进去的东西，可以拿掉；徽标是系统给出的状态，只读。">
        <Stage className="gap-4">
          <Chip icon={<IconTarget />} onRemove={() => {}} removeLabel="移除目标">
            目标
          </Chip>
          <Badge tone="success" dot>
            已连接
          </Badge>
        </Stage>
      </Section>

      <Section title="使用规则">
        <Rules>
          <Rule>removeLabel 写清移除的是什么（「移除 3 条批注」），它是移除键的读屏名称，也是提示文字。</Rule>
          <Rule>移除后由列表的持有方把焦点交给下一枚芯片或输入框，不要让焦点掉回页面顶部。</Rule>
          <Rule>同一排的引用、选区、目标都用芯片，高度一致；不要一种用芯片、一种自己拼胶囊。</Rule>
          <Rule kind="dont">不要用芯片表达状态，也不要把整枚芯片做成按钮；要点击打开的东西用 Button。</Rule>
        </Rules>
      </Section>
    </Page>
  ),
}
