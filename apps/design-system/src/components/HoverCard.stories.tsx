import type { Meta, StoryObj } from "@storybook/react-vite"
import { Page, Rule, Rules, Section, SpecRow, Stage } from "../docs/kit"
import {
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
  HoverCard,
  HoverCardContent,
  HoverCardTrigger,
} from "@ftai/design-system"
import { useState } from "react"

const MODELS = [
  { id: "flash", name: "DeepSeek V4.1 Flash", note: "速度快、成本低，适合日常问答与轻量任务。" },
  { id: "astra", name: "GPT-6.2 Astra", note: "顶级旗舰，擅长复杂推理、编程与多步骤任务。" },
  { id: "sol", name: "GPT-6.2 Sol", note: "综合能力强，兼顾速度与成本。" },
  { id: "kimi", name: "Kimi K3.1 Pro", note: "长上下文，适合读长文档。" },
  { id: "grok", name: "Grok 4.7", note: "编程与实时信息。" },
]

/** 菜单项上挂资料卡：指针一路划过时只该有一张卡 */
function ModelMenu() {
  const [value, setValue] = useState("flash")
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button>选择模型</Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start">
        <DropdownMenuRadioGroup value={value} onValueChange={setValue}>
          {MODELS.map((model) => (
            <HoverCard key={model.id}>
              <HoverCardTrigger asChild>
                <DropdownMenuRadioItem value={model.id}>{model.name}</DropdownMenuRadioItem>
              </HoverCardTrigger>
              <HoverCardContent side="left" align="start" sideOffset={8}>
                <div className="flex flex-col gap-1">
                  <span className="font-medium text-foreground">{model.name}</span>
                  <span className="text-small text-muted-foreground">{model.note}</span>
                </div>
              </HoverCardContent>
            </HoverCard>
          ))}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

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

      <Section title="菜单项上的资料卡" note="菜单里焦点跟着指针走，卡片只认焦点：停在一项上约 0.7 秒出现，划过去的项不会弹卡，任何时候最多一张。">
        <Stage className="justify-end py-10 pe-16">
          <ModelMenu />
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
