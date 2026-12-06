import type { Meta, StoryObj } from "@storybook/react-vite"
import { IconDownload, IconFileZip } from "@tabler/icons-react"
import { useId, useState } from "react"
import { Page, Rule, Rules, Section, SpecRow, Stage } from "../docs/kit"
import { Button } from "./Button"
import { Progress, ProgressRing, type ProgressTone } from "./Progress"
import { Spinner } from "./Spinner"

const meta = {
  title: "组件/进度 Progress",
  component: Progress,
  args: { value: 40, max: 100, tone: "primary", "aria-label": "下载进度" },
  argTypes: {
    value: { control: { type: "number", min: 0, max: 100, step: 10 } },
    tone: { control: "inline-radio", options: ["primary", "success", "warning", "danger"] },
  },
} satisfies Meta<typeof Progress>

export default meta
type Story = StoryObj<typeof meta>

/** 调参台：用上下箭头改 value 看宽度过渡；清空 value 变成不确定进度。 */
export const 调参台: Story = {
  parameters: { layout: "centered" },
  decorators: [
    (Story) => (
      <div className="w-80">
        <Story />
      </div>
    ),
  ],
}

const TONES: { tone: ProgressTone; value: number; text: string }[] = [
  { tone: "primary", value: 64, text: "进行中" },
  { tone: "success", value: 100, text: "完成" },
  { tone: "warning", value: 92, text: "额度将满：本月对话额度已用 92%" },
  { tone: "danger", value: 38, text: "失败：停在中断的位置，不清零" },
]

export const 规格: Story = {
  render: () => (
    <Page
      title="进度 Progress"
      lead="4px 高的胶囊进度条，轨道 muted。知道总量用确定进度，值变化时填充块平移过渡 220ms ease-move；不知道总量用不确定进度，一段滑块循环滑过。另有 14–20px 的环形进度，放在行尾和按钮里。"
    >
      <Section title="确定进度" note="填充块整条平移，只动 transform。连续的小步更新会被过渡抹平，看起来是匀速前进。">
        <div className="rounded-lg border border-border bg-background px-6">
          {[0, 8, 45, 100].map((value) => (
            <SpecRow key={value} name={`${value}%`} value={`aria-valuenow=${value}`}>
              <Progress value={value} aria-label="示例进度" className="max-w-80" />
            </SpecRow>
          ))}
        </div>
      </Section>

      <Section title="色调" note="色调跟着结果走，切换时颜色瞬时变化。">
        <div className="rounded-lg border border-border bg-background px-6">
          {TONES.map(({ tone, value, text }) => (
            <SpecRow key={tone} name={tone} value={`${value}%`}>
              <Progress value={value} tone={tone} aria-label={text} className="max-w-80" />
              <span className="text-small text-faint-foreground">{text}</span>
            </SpecRow>
          ))}
        </div>
      </Section>

      <Section
        title="不确定进度"
        note="40% 宽的滑块从左外侧滑到右外侧，1.4s 一轮，两头慢中间快。系统开启「减少动态效果」时不再滑动，整条在 25% 与 100% 透明度间呼吸。"
      >
        <Stage className="flex-col items-stretch gap-2">
          <span className="text-small text-muted-foreground">正在准备工作区索引…</span>
          <Progress aria-label="正在准备工作区索引" />
        </Stage>
      </Section>

      <Section title="环形进度" note="与 Spinner 同一套线宽、底环与尺寸，可以在同一位置互换：不知道进度时是 Spinner，知道了换成环。">
        <div className="rounded-lg border border-border bg-background px-6">
          {(["sm", "md", "lg"] as const).map((size) => (
            <SpecRow key={size} name={size} value={{ sm: "14px", md: "16px", lg: "20px" }[size]}>
              <Spinner size={size} className="text-primary" />
              <ProgressRing size={size} value={15} aria-label="进度 15%" />
              <ProgressRing size={size} value={60} aria-label="进度 60%" />
              <ProgressRing size={size} value={100} tone="success" aria-label="已完成" />
              <ProgressRing size={size} value={40} tone="danger" aria-label="失败" />
            </SpecRow>
          ))}
        </div>
      </Section>

      <Section title="使用规则">
        <Rules>
          <Rule>必须给 aria-label 或 aria-labelledby，说清楚是什么在进行。</Rule>
          <Rule>旁边写已完成量与总量（134 / 186 MB），百分比是辅助；总量未知时只写在做什么。</Rule>
          <Rule>一知道总量就从不确定切到确定，不要一直滑。</Rule>
          <Rule>失败时停在中断的位置换成危险色，让用户知道已经走了多少。</Rule>
          <Rule kind="dont">不要伪造进度（定时往前挪）。真不知道就用不确定进度。</Rule>
          <Rule kind="dont">300ms 内能完成的操作不要出进度条，用按钮自己的 loading。</Rule>
        </Rules>
      </Section>
    </Page>
  ),
}

const TOTAL_MB = 186
type Phase = "idle" | "connecting" | "downloading" | "done" | "failed"

function DownloadDemo() {
  const titleId = useId()
  const [phase, setPhase] = useState<Phase>("idle")
  const [received, setReceived] = useState(0)
  const percent = Math.round((received / TOTAL_MB) * 100)

  const advance = (fraction: number) => {
    const next = Math.min(TOTAL_MB, received + TOTAL_MB * fraction)
    setReceived(next)
    setPhase(next >= TOTAL_MB ? "done" : "downloading")
  }
  const reset = () => {
    setReceived(0)
    setPhase("idle")
  }

  const active = phase === "connecting" || phase === "downloading"
  const tone: ProgressTone = phase === "done" ? "success" : phase === "failed" ? "danger" : "primary"
  const status = {
    idle: "未开始",
    connecting: "正在连接下载服务器…",
    downloading: `${Math.round(received)} / ${TOTAL_MB} MB`,
    done: "下载完成，重启后安装",
    failed: `网络中断，已下载 ${Math.round(received)} MB`,
  }[phase]

  return (
    <div className="flex w-full flex-col gap-6">
      <div className="flex flex-col gap-2 rounded-lg border border-border bg-card p-4">
        <div className="flex items-center gap-2">
          <IconDownload size={16} className="text-muted-foreground" aria-hidden />
          <span id={titleId} className="flex-1 text-control font-medium text-foreground">
            FtAi Desktop 0.15.10
          </span>
          {(phase === "downloading" || phase === "failed") && (
            <span className="num text-small text-muted-foreground">{percent}%</span>
          )}
        </div>
        {/* 连接阶段不知道总量，传 null 显示不确定进度 */}
        <Progress value={phase === "connecting" ? null : received} max={TOTAL_MB} tone={tone} aria-labelledby={titleId} />
        <span className="num text-small text-faint-foreground">{status}</span>
      </div>

      <div className="flex items-center gap-2 rounded-md border border-border-subtle px-3 py-2">
        <IconFileZip size={16} className="text-muted-foreground" aria-hidden />
        <span className="flex-1 truncate text-control text-foreground">FtAi-Desktop-0.15.10-arm64.dmg</span>
        {phase === "connecting" ? (
          <Spinner size="md" className="text-primary" label="正在连接" />
        ) : (
          <ProgressRing value={received} max={TOTAL_MB} tone={tone} aria-label="下载进度" />
        )}
      </div>

      <div className="flex flex-wrap gap-2">
        <Button size="sm" variant="primary" disabled={active || phase === "done"} onClick={() => setPhase("connecting")}>
          {phase === "failed" ? "继续下载" : "开始下载"}
        </Button>
        <Button size="sm" disabled={!active} onClick={() => advance(0.1)}>
          +10%
        </Button>
        <Button size="sm" disabled={!active} onClick={() => advance(0.35)}>
          +35%
        </Button>
        <Button size="sm" variant="destructive-ghost" disabled={!active} onClick={() => setPhase("failed")}>
          模拟中断
        </Button>
        <Button size="sm" variant="ghost" onClick={reset}>
          重置
        </Button>
      </div>
    </div>
  )
}

export const 交互: Story = {
  render: () => (
    <Page
      title="下载进度"
      lead="点「开始下载」先进入不确定进度（还在连接，不知道总量），再点 +10% / +35% 推进，看填充块平移过渡。工具栏「动效 → 慢放 ×5」能看清 220ms 的过渡曲线；不确定滑块的循环周期不随慢放变化。"
    >
      <Section title="应用更新" note="条与环绑定同一个值。中断后停在原位换成危险色，「继续下载」从断点接着走。">
        <Stage>
          <DownloadDemo />
        </Stage>
      </Section>
    </Page>
  ),
}
