import type { Meta, StoryObj } from "@storybook/react-vite"
import { Page, Rule, Rules, Section } from "./docs/kit"

const meta = { title: "总览/工作台说明" } satisfies Meta
export default meta
type Story = StoryObj<typeof meta>

const PRINCIPLES = [
  ["先竖切样板页，绝不横切全仓", "每次只选一个真实页面做完整视觉与交互升级，整屏认可后再落代码；绝不提前全仓替换几百个文件。"],
  ["先定密度与组合层，再抽原子 token", "桌面观感由页面头部、分组、设置行、列表行和紧凑行高共同决定，不再孤立替换字号或按钮类名。"],
  ["交互反馈及时、克制、不添乱", "按下 60ms 内有可见回应；超过 300ms 才出转圈且至少停 400ms；弹层触发器不做几何缩放，避免浮层抖动。"],
  ["不做大跃进，不搞清零运动", "不破坏插件 SDK 契约，不设全仓清零守卫 KPI；设计系统只沉淀已经被真实样板页验证过的内容。"],
]

const SLICE_QUEUE = [
  ["01", "设置页", "进行中 · 第一刀", "结构规整、风险最低。先把中文桌面密度、界面紧凑行高、页头/分组/设置行组合规格与控件手感跑通。"],
  ["02", "左侧栏与主对话壳层", "待排期", "决定应用打开后的第一印象。承接设置页验证过的视觉语言，整体优化侧栏密度、顶栏与输入框工具栏。"],
  ["03", "插件与能力中心", "待排期", "列表页与详情页的信息层级、状态徽标与安装/更新异步按钮体验。"],
  ["04", "金融自选与密集数据视图", "待排期", "高频行情跳动、等宽数字对齐、紧凑表格密度与图表工具栏。"],
]

export const 工作台说明: Story = {
  render: () => (
    <Page
      title="FtAi 视觉升级工作台"
      lead="这是一个独立于主应用的 Storybook 与展板沙盒，用来做「竖切样板页对比」与「动效手感调试」。这里的所有 token 和基础件都是草稿，只有经过整屏验收的方案才会落进应用。"
    >
      <Section title="四条工作铁律">
        <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
          {PRINCIPLES.map(([title, text]) => (
            <div key={title} className="flex flex-col gap-1.5 rounded-lg border border-border bg-background p-5">
              <span className="text-subtitle font-semibold text-foreground">{title}</span>
              <span className="text-small text-muted-foreground">{text}</span>
            </div>
          ))}
        </div>
      </Section>

      <Section title="竖切顺序（一页一验收）">
        <ol className="grid grid-cols-1 gap-3 md:grid-cols-2">
          {SLICE_QUEUE.map(([n, title, status, text], i) => (
            <li key={n} className="flex gap-4 rounded-lg border border-border bg-background p-5">
              <span
                className={
                  i === 0
                    ? "num grid size-7 shrink-0 place-items-center rounded-full bg-primary text-control font-semibold text-primary-foreground"
                    : "num grid size-7 shrink-0 place-items-center rounded-full bg-muted text-control font-semibold text-muted-foreground"
                }
              >
                {n}
              </span>
              <div className="flex flex-col gap-1">
                <div className="flex items-center gap-2">
                  <span className="text-body font-medium text-foreground">{title}</span>
                  <span className="rounded-xs bg-surface px-1.5 py-0.5 text-caption text-muted-foreground">{status}</span>
                </div>
                <span className="text-small text-muted-foreground">{text}</span>
              </div>
            </li>
          ))}
        </ol>
      </Section>

      <Section title="如何使用本工作台">
        <Rules>
          <Rule>「样板页」是主评审区：按页面并排对照现状与候选方案，评审整屏密度、层级与深浅色效果。</Rule>
          <Rule>「动效与交互」保留了按压手感、时长曲线、异步等待阈值、复制与行情跳动实验室；顶部工具栏支持「慢放 ×5」。</Rule>
          <Rule>「展板」把样板页对比区与动效实验室汇成一页，可构建为独立静态页分享查看。</Rule>
          <Rule kind="dont">不再维护脱离页面语境的孤立零件陈列墙，也不在视觉定稿前反向约束主应用代码。</Rule>
        </Rules>
      </Section>
    </Page>
  ),
}
