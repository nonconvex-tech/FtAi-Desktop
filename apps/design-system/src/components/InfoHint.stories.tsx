import type { Meta, StoryObj } from "@storybook/react-vite"
import { Page, Rule, Rules, Section, SpecRow, Stage } from "../docs/kit"
import { Dialog, DialogBody, DialogContent, DialogTrigger, InfoHint, Popover, PopoverContent, PopoverTrigger } from "@ftai/design-system"

const meta = {
  title: "组件/说明提示 InfoHint",
  component: InfoHint,
  args: { label: "什么是 Token", content: "模型读写文字的计量单位。一个汉字约 1–2 个 Token，一个英文单词约 1 个。" },
} satisfies Meta<typeof InfoHint>

export default meta
type Story = StoryObj<typeof meta>

/** 调参台：改读屏名称与说明文字。 */
export const 调参台: Story = {
  parameters: { layout: "centered" },
  render: (args) => (
    <span className="inline-flex items-center gap-1 text-body text-foreground">
      本轮消耗 Token
      <InfoHint {...args} />
    </span>
  ),
}

const SECTIONS = [
  { title: "简介", body: "MACD 由快慢两条指数移动平均线的差值（DIF）、DIF 的移动平均（DEA）和两者之差的柱状图组成。" },
  { title: "计算方法", body: "DIF = EMA(收盘价, 12) − EMA(收盘价, 26)；DEA = EMA(DIF, 9)；柱 = 2 ×（DIF − DEA）。" },
  { title: "应用", body: "DIF 上穿 DEA 常被看作转强信号，下穿看作转弱；柱由负转正、由正转负表示动能变化。" },
]

/** 长说明：提示只显示「MACD 说明」，点击打开对话框；用 DialogTrigger 套住，关闭后焦点回到「?」 */
function IndicatorHeader() {
  return (
    <span className="inline-flex items-center gap-1 text-caption text-muted-foreground">
      <Dialog>
        <DialogTrigger asChild>
          <InfoHint label="MACD 说明" />
        </DialogTrigger>
        <DialogContent title="MACD" size="lg">
          <DialogBody className="flex flex-col gap-4 text-body">
            {SECTIONS.map((section) => (
              <section key={section.title}>
                <h3 className="font-semibold text-foreground">{section.title}</h3>
                <p className="mt-1 text-muted-foreground">{section.body}</p>
              </section>
            ))}
          </DialogBody>
        </DialogContent>
      </Dialog>
      <span className="num">MACD(12,26,9)</span>
      <span className="num text-success">DIF 1.24</span>
      <span className="num text-destructive">DEA 1.31</span>
    </span>
  )
}

export const 规格: Story = {
  render: () => (
    <Page
      title="说明提示 InfoHint"
      lead="跟在一个词、指标名或设置项后面的「?」，解释它是什么。它是文字的注脚，不是操作按钮：大小跟随所在文字，平时次级文字色，悬停或键盘聚焦时变成正文色，没有底色、不缩放。点击区域透明地补到 24px。"
    >
      <Section title="大小跟随文字" note="圆圈是 1em，不小于 12px，对齐文字中线。">
        <div className="rounded-lg border border-border bg-background px-6">
          <SpecRow name="caption" value="11px → 12px">
            <span className="inline-flex items-center gap-1 text-caption text-muted-foreground">
              成交额
              <InfoHint label="什么是成交额" content="当日成交股数乘以成交价格的总和。" />
            </span>
          </SpecRow>
          <SpecRow name="small" value="12px">
            <span className="inline-flex items-center gap-1 text-small text-muted-foreground">
              换手率
              <InfoHint label="什么是换手率" content="当日成交股数占流通股本的比例。" />
            </span>
          </SpecRow>
          <SpecRow name="body" value="14px">
            <span className="inline-flex items-center gap-1 text-body text-foreground">
              保留的 worktree 数量
              <InfoHint label="worktree 数量说明" content="超过这个数量时，最久没用过的 worktree 会被自动清理。" />
            </span>
          </SpecRow>
        </div>
      </Section>

      <Section title="短说明：悬停即看" note="一两句话的说明传 content：悬停或键盘聚焦时用提示显示，读屏把它当作描述读出（说明常驻在隐藏节点里，不依赖提示出现）。">
        <Stage className="justify-center py-10">
          <span className="inline-flex items-center gap-1 text-body text-foreground">
            本轮消耗 Token
            <InfoHint label="什么是 Token" content="模型读写文字的计量单位。一个汉字约 1–2 个 Token，一个英文单词约 1 个。" />
          </span>
        </Stage>
      </Section>

      <Section
        title="长说明：点击打开"
        note="几段文字、带小标题的说明不塞进提示：不传 content，提示只显示 label，点击打开对话框或弹出层。可以套 DialogTrigger / PopoverTrigger asChild，也可以传 onClick。"
      >
        <Stage className="justify-center gap-10 py-10">
          <IndicatorHeader />
          <span className="inline-flex items-center gap-1 text-small text-muted-foreground">
            推理强度
            <Popover>
              <PopoverTrigger asChild>
                <InfoHint label="推理强度说明" />
              </PopoverTrigger>
              <PopoverContent side="top" className="flex flex-col gap-2 text-small">
                <p className="font-medium text-foreground">推理强度</p>
                <p className="text-muted-foreground">强度越高，模型在回答前思考得越久，复杂问题更可靠，但回复更慢、消耗更多。</p>
                <p className="text-muted-foreground">日常问答用「低」即可，排查疑难问题时再调高。</p>
              </PopoverContent>
            </Popover>
          </span>
        </Stage>
      </Section>

      <Section title="使用规则">
        <Rules>
          <Rule>label 说清解释的是什么（「什么是换手率」「MACD 说明」），它是读屏名称；短说明写在 content 里。</Rule>
          <Rule>说明能放进一两句话时用 content，悬停即看；放不下才点击打开，不要把几段文字塞进提示。</Rule>
          <Rule kind="dont">不要拿它当操作按钮（「查看用量」「打开详情」这类操作用 IconButton），也不要换成 ⓘ 或别的图标。</Rule>
          <Rule kind="dont">设置项能用一行说明文字讲清的，直接写在说明文字里，不用藏进「?」。</Rule>
        </Rules>
      </Section>
    </Page>
  ),
}
