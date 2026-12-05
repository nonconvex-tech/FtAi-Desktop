import type { Meta, StoryObj } from "@storybook/react-vite"
import { IconAlertCircle, IconCopy } from "@tabler/icons-react"
import { Page, Rule, Rules, Section, SpecRow, Stage } from "../docs/kit"
import { Button, Disclosure, Input, Switch } from "@ftai/design-system"

const meta = {
  title: "组件/折叠 Disclosure",
  component: Disclosure,
  args: { label: "高级", size: "sm", defaultOpen: false, children: null },
  argTypes: { size: { control: "inline-radio", options: ["xs", "sm"] } },
} satisfies Meta<typeof Disclosure>

export default meta
type Story = StoryObj<typeof meta>

/** 调参台：切换档位、初始展开。 */
export const 调参台: Story = {
  parameters: { layout: "centered" },
  render: (args) => (
    <div className="w-80">
      <Disclosure {...args}>
        <p className="mt-1 px-3 text-small text-muted-foreground">默认收起的次要内容。</p>
      </Disclosure>
    </div>
  ),
}

export const 规格: Story = {
  render: () => (
    <Page
      title="折叠 Disclosure"
      lead="一行可点的标题，点开显示下面的内容，用于默认收起的次要内容。标题是 subtle 按钮，前面的右箭头展开时转到朝下；收起时内容隐藏而不卸载，展开时淡入，不做高度动画。"
    >
      <Section title="两档" note="xs 给卡片、消息里的附加信息；sm 给表单里的分组。">
        <div className="rounded-lg border border-border bg-background px-6">
          <SpecRow name="xs" value="24px · 12px 字">
            <Disclosure size="xs" label="技术详情">
              <p className="mt-1 px-2.5 text-small text-muted-foreground">请求 ID 与原始报错。</p>
            </Disclosure>
          </SpecRow>
          <SpecRow name="sm" value="28px · 13px 字">
            <Disclosure label="高级">
              <p className="mt-1 px-3 text-small text-muted-foreground">不常改的设置。</p>
            </Disclosure>
          </SpecRow>
        </div>
      </Section>

      <Section title="长标题截断" note="标题最宽占满外层，超出时一行截断。">
        <Stage className="justify-center py-8">
          <div className="w-64 rounded-lg border border-border bg-card p-3">
            <Disclosure size="xs" label="read_file  /Users/me/projects/desktop/packages/design-system/src/components/Disclosure.tsx">
              <p className="mt-1 px-2.5 text-small text-muted-foreground">工具的完整参数与结果。</p>
            </Disclosure>
          </div>
        </Stage>
      </Section>

      <Section title="表单里的「高级」" note="标题按钮自带内边距，要和上面的字段标签左对齐时在 className 里写负的外边距（布局类）。">
        <Stage className="justify-center py-10">
          <div className="flex w-[420px] flex-col gap-3 rounded-lg border border-border bg-card p-4">
            <label className="flex flex-col gap-1.5 text-control font-medium text-foreground">
              名称
              <Input placeholder="留空时根据任务内容自动命名" />
            </label>
            <Disclosure label="高级" className="-ms-3" contentClassName="mt-1 ps-3">
              <div className="flex items-center justify-between py-2">
                <span className="text-body text-foreground">每次运行新开对话</span>
                <Switch aria-label="每次运行新开对话" defaultChecked />
              </div>
            </Disclosure>
          </div>
        </Stage>
      </Section>

      <Section title="错误卡片里的「技术详情」">
        <Stage className="justify-center py-10">
          <div className="flex w-[420px] gap-2 rounded-lg border border-border bg-card p-3">
            <IconAlertCircle aria-hidden className="mt-0.5 size-4 shrink-0 text-destructive" />
            <div className="flex min-w-0 flex-1 flex-col gap-1">
              <span className="text-body font-medium text-foreground">请求失败</span>
              <span className="text-small text-muted-foreground">模型服务暂时不可用，请稍后重试。</span>
              <Disclosure size="xs" label="技术详情" className="-ms-2.5" contentClassName="mt-1 ps-2.5">
                <div className="flex items-center gap-2">
                  <span className="text-small text-muted-foreground">仅用于排查问题</span>
                  <Button variant="subtle" size="xs" icon={<IconCopy />}>
                    复制详情
                  </Button>
                </div>
                <pre className="mt-1 max-h-36 overflow-auto whitespace-pre-wrap text-caption text-muted-foreground">HTTP 503 · request_id 7f3c…</pre>
              </Disclosure>
            </div>
          </div>
        </Stage>
      </Section>

      <Section title="使用规则">
        <Rules>
          <Rule>默认收起的次要内容用 Disclosure：表单里的「高级」、错误里的「技术详情」、展开看全部的结果列表。</Rule>
          <Rule>要随数据重置展开状态时用 defaultOpen 加 key；要从外面控制时传 open 与 onOpenChange。</Rule>
          <Rule kind="dont">不用原生 &lt;details&gt; / &lt;summary&gt;，也不自己拼箭头和按钮；整行点击的分组折叠（侧栏分组）是另一种交互面，不用它。</Rule>
        </Rules>
      </Section>
    </Page>
  ),
}
