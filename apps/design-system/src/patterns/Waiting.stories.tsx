import type { Meta, StoryObj } from "@storybook/react-vite"
import { IconPlayerPlay } from "@tabler/icons-react"
import { useEffect, useState } from "react"
import { Button } from "../components/Button"
import { Progress } from "../components/Progress"
import { Pending, Skeleton, SkeletonText } from "../components/Skeleton"
import { Spinner } from "../components/Spinner"
import { Page, Rule, Rules, Section } from "../docs/kit"

const meta = { title: "动效与交互/等待节奏" } satisfies Meta
export default meta
type Story = StoryObj<typeof meta>

const TIERS = [
  ["< 300ms", "什么都不显示", "按压反馈已经说明「点中了」。这时插进 spinner 只会一闪而过，反而让界面显得卡。"],
  ["300ms – 1s", "就地的小 spinner", "出现在触发的位置（按钮里、行尾），出现后至少停留 400ms。"],
  ["1s – 10s", "骨架屏或进度条", "首次加载用按内容形状拼的骨架；知道总量就用进度条。"],
  ["> 10s", "进度 + 可取消", "给出百分比或已完成的条目，并提供取消；用户可以离开去做别的事。"],
]

function Card({ title, ms }: { title: string; ms: number }) {
  const [round, setRound] = useState(0)
  const [loading, setLoading] = useState(false)
  useEffect(() => {
    if (round === 0) return
    setLoading(true)
    const timer = window.setTimeout(() => setLoading(false), ms)
    return () => window.clearTimeout(timer)
  }, [round, ms])
  return (
    <div className="flex flex-col gap-3 rounded-lg border border-border bg-background p-4">
      <div className="flex items-center justify-between">
        <span className="text-control font-medium text-foreground">{title}</span>
        <Button size="sm" variant="secondary" icon={<IconPlayerPlay />} onClick={() => setRound((r) => r + 1)}>
          加载
        </Button>
      </div>
      <Pending
        loading={loading}
        className="min-h-[92px]"
        fallback={
          <div className="flex gap-3">
            <Skeleton className="size-10 shrink-0 rounded-full" />
            <SkeletonText lines={3} className="flex-1 pt-1" />
          </div>
        }
      >
        {round === 0 ? (
          <p className="text-small text-faint-foreground">点「加载」模拟一次 {ms}ms 的请求。</p>
        ) : (
          <div className="flex gap-3">
            <div className="grid size-10 shrink-0 place-items-center rounded-full bg-primary-subtle text-control font-semibold text-link">研</div>
            <div className="flex flex-col gap-0.5">
              <span className="text-body font-medium text-foreground">研究笔记</span>
              <span className="text-small text-muted-foreground">12 个对话 · 3 个数据源 · 上次打开于今天 09:41</span>
            </div>
          </div>
        )}
      </Pending>
    </div>
  )
}

function DownloadDemo() {
  const [value, setValue] = useState<number | null>(0)
  const [running, setRunning] = useState(false)
  useEffect(() => {
    if (!running) return
    const timer = window.setInterval(() => {
      setValue((v) => {
        const next = Math.min(100, (v ?? 0) + 7)
        if (next >= 100) setRunning(false)
        return next
      })
    }, 300)
    return () => window.clearInterval(timer)
  }, [running])
  const done = value === 100
  return (
    <div className="flex flex-col gap-3 rounded-lg border border-border bg-background p-4">
      <div className="flex items-center gap-3">
        <div className="flex min-w-0 flex-1 flex-col">
          <span className="truncate text-control font-medium text-foreground">FtAi-Desktop-0.15.10-arm64.dmg</span>
          <span className="num text-caption text-faint-foreground">{done ? "已完成 · 212 MB" : `${Math.round(((value ?? 0) / 100) * 212)} / 212 MB`}</span>
        </div>
        {running && <Spinner size="sm" className="text-muted-foreground" />}
        <Button
          size="sm"
          variant={running ? "ghost" : "secondary"}
          onClick={() => {
            if (running) return setRunning(false)
            if (done) setValue(0)
            setRunning(true)
          }}
        >
          {running ? "取消" : done ? "重新下载" : "开始"}
        </Button>
      </div>
      <Progress value={value} tone={done ? "success" : "primary"} aria-label="下载进度" />
    </div>
  )
}

export const 等待阈值: Story = {
  render: () => (
    <Page title="等待" lead="等待指示按时长分四档。所有组件共用同一个节奏：超过 300ms 才出现，出现后至少 400ms，内容到达时淡入替换。">
      <Section title="四档">
        <div className="grid grid-cols-1 gap-3 md:grid-cols-4">
          {TIERS.map(([t, name, text]) => (
            <div key={t} className="flex flex-col gap-1 rounded-lg border border-border bg-background p-4">
              <span className="num text-caption text-faint-foreground">{t}</span>
              <span className="text-control font-medium text-foreground">{name}</span>
              <span className="text-small text-muted-foreground">{text}</span>
            </div>
          ))}
        </div>
      </Section>
      <Section title="对比三种耗时" note="同一张卡片，分别模拟 150ms、800ms、3s。150ms 的那张全程看不到骨架。">
        <div className="grid grid-cols-1 gap-3 md:grid-cols-3">
          <Card title="150ms" ms={150} />
          <Card title="800ms" ms={800} />
          <Card title="3s" ms={3000} />
        </div>
      </Section>
      <Section title="知道总量时用进度">
        <DownloadDemo />
      </Section>
      <Section title="规则">
        <Rules>
          <Rule>骨架只用于「还没有内容」的首次加载；刷新已有内容时保留旧内容，在角落放小 spinner。</Rule>
          <Rule>spinner 放在触发的位置，不放全屏遮罩；遮罩会挡住用户继续做别的事。</Rule>
          <Rule kind="dont">不要为了「显得在努力」故意延长等待指示。</Rule>
        </Rules>
      </Section>
    </Page>
  ),
}
