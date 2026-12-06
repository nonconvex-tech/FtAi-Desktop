import type { Meta, StoryObj } from "@storybook/react-vite"
import { IconDeviceFloppy, IconRefresh, IconSend } from "@tabler/icons-react"
import { Page, Rule, Rules, Section, Stage } from "../docs/kit"
import { AsyncButton } from "./AsyncButton"
import { CopyButton } from "./CopyButton"
import { Disclosure } from "./Disclosure"
import { QuoteTicker } from "./QuoteTicker"

const meta = { title: "动效与交互/操作反馈" } satisfies Meta
export default meta
type Story = StoryObj<typeof meta>

const wait = (ms: number, fail = false) =>
  new Promise<void>((resolve, reject) => window.setTimeout(() => (fail ? reject(new Error("demo")) : resolve()), ms))

export const 异步操作: Story = {
  render: () => (
    <Page
      title="异步操作的反馈"
      lead="一次点击有四个时刻：按下、等待、加载、结果。按下的反馈不等请求；快请求不闪 spinner；成功一闪而过，失败停下来等用户处理。"
    >
      <Section title="三种结果" note="点一下观察。成功：对勾以弹簧弹出、1.2 秒后复原；失败：左右抖动一次、文字换成「重试」，并保持到下次点击。">
        <Stage className="justify-center gap-6 py-12">
          <AsyncButton variant="primary" size="lg" icon={<IconDeviceFloppy />} successLabel="已保存" action={() => wait(180)}>
            保存（快）
          </AsyncButton>
          <AsyncButton variant="primary" size="lg" icon={<IconSend />} successLabel="已发送" action={() => wait(1400)}>
            发送（慢）
          </AsyncButton>
          <AsyncButton variant="secondary" size="lg" icon={<IconRefresh />} successLabel="已同步" action={() => wait(900, true)}>
            同步（失败）
          </AsyncButton>
        </Stage>
      </Section>
      <Section title="规则">
        <Rules>
          <Rule>结果就在按钮上表达，用户的视线本来就在这里；需要解释原因的失败，再加一条轻提示。</Rule>
          <Rule>成功后如果界面本身已经变化（列表多了一项、面板关闭），就不再显示对勾，结果本身就是反馈。</Rule>
          <Rule>结果文字经 aria-live 读出；抖动在「减少动态效果」下换成描边闪一次。</Rule>
          <Rule kind="dont">不要用模态框告诉用户「保存成功」。</Rule>
        </Rules>
      </Section>
    </Page>
  ),
}

export const 复制: Story = {
  render: () => (
    <Page title="复制" lead="图标原地换成对勾并弹出，1.5 秒后复原。反馈出现在用户正在看的位置，不弹 Toast。">
      <Section title="代码块与 API Key">
        <div className="flex flex-col gap-3">
          <div className="flex items-center gap-2 rounded-lg border border-border bg-surface py-1.5 pr-1.5 pl-3">
            <code className="min-w-0 flex-1 truncate text-small text-foreground">pnpm --dir upstream/apps/design-system storybook</code>
            <CopyButton text="pnpm --dir upstream/apps/design-system storybook" />
          </div>
          <div className="flex items-center gap-2 rounded-lg border border-border bg-card py-1.5 pr-1.5 pl-3">
            <span className="text-small text-muted-foreground">API Key</span>
            <code className="min-w-0 flex-1 truncate text-small text-foreground">sk-demo-••••••••••••••••4f2a</code>
            <CopyButton text="sk-demo-example" label="复制 API Key" />
          </div>
        </div>
      </Section>
    </Page>
  ),
}

export const 折叠展开: Story = {
  render: () => (
    <Page
      title="折叠展开"
      lead="内容把下方推开，所以这里动的是高度（grid-template-rows 0fr → 1fr），220ms move 曲线；箭头与内容同步转动。收起的内容不可聚焦。"
    >
      <Section title="工具调用轨迹">
        <div className="flex flex-col rounded-lg border border-border bg-background p-2">
          <Disclosure title="读取 portfolio.xlsx" meta="0.4s" defaultOpen>
            <p className="text-small text-muted-foreground">读到 3 个工作表、128 行持仓记录，已按代码合并重复项。</p>
          </Disclosure>
          <Disclosure title="查询 12 只股票的最新行情" meta="1.2s">
            <p className="text-small text-muted-foreground">行情来自实时数据源，延迟小于 3 秒；停牌 1 只，按最后成交价计算。</p>
          </Disclosure>
          <Disclosure title="生成周报表格" meta="2.8s">
            <p className="text-small text-muted-foreground">输出 1 张表格与 2 张图表，已保存到工作区的 reports/ 目录。</p>
          </Disclosure>
        </div>
      </Section>
    </Page>
  ),
}

export const 行情跳动: Story = {
  render: () => (
    <Page
      title="行情跳动"
      lead="价格变化时单元格底色闪一下再褪去（900ms），涨红跌绿；不滚动数字、不位移，高频刷新也不晃眼。数字等宽，变化时列宽不跳。"
    >
      <Section title="自选列表片段">
        <div className="rounded-lg border border-border bg-background px-4 py-2">
          <QuoteTicker />
        </div>
      </Section>
      <Section title="规则">
        <Rules>
          <Rule>闪烁只用颜色，「减少动态效果」下保留（颜色变化不属于运动）。</Rule>
          <Rule kind="dont">不要用涨跌色闪整行，也不要给数字加滚动动画。</Rule>
        </Rules>
      </Section>
    </Page>
  ),
}
