import type { Meta, StoryObj } from "@storybook/react-vite"
import { IconRefresh } from "@tabler/icons-react"
import { useEffect, useState } from "react"
import { Page, Rule, Rules, Section, SpecRow, Stage } from "../docs/kit"
import { cn } from "../lib/cn"
import { Button } from "./Button"
import { Card } from "./Card"
import { Pending, Skeleton, SkeletonText } from "./Skeleton"

const meta = {
  title: "组件/骨架屏 Skeleton",
  component: Skeleton,
} satisfies Meta<typeof Skeleton>

export default meta
type Story = StoryObj<typeof meta>

export const 规格: Story = {
  render: () => (
    <Page
      title="骨架屏 Skeleton"
      lead="内容还没到时，先按内容的形状占位。muted 底上一道 muted-hover 光泽从左扫到右，1.6s 一轮，线性匀速。系统开启「减少动态效果」时光泽停下，只剩静态底色。"
    >
      <Section title="基本形状" note="Skeleton 是一块 8px 圆角的底，尺寸和圆角用 className 给，跟着要替换的内容走。">
        <div className="rounded-lg border border-border bg-background px-6">
          <SpecRow name="块" value="rounded-md">
            <Skeleton className="h-16 w-full max-w-80" />
          </SpecRow>
          <SpecRow name="单行" value="h-3">
            <Skeleton className="h-3 w-48" />
          </SpecRow>
          <SpecRow name="头像 / 图标" value="rounded-full · rounded-xs">
            <Skeleton className="size-8 rounded-full" />
            <Skeleton className="size-4 rounded-xs" />
          </SpecRow>
          <SpecRow name="SkeletonText" value="lines=1 / 3 / 5，末行 60%">
            <div className="grid w-full grid-cols-3 gap-6">
              <SkeletonText lines={1} />
              <SkeletonText lines={3} />
              <SkeletonText lines={5} />
            </div>
          </SpecRow>
        </div>
      </Section>

      <Section title="按内容拼形状" note="骨架的行数、行高、左右结构要和真实内容一致，内容到达时只是「填进去」，版面不跳。">
        <Stage className="items-start gap-6">
          <div className="flex w-60 flex-col gap-1 rounded-lg bg-surface p-2">
            {[70, 90, 55, 80].map((width) => (
              <div key={width} className="flex h-control-sm items-center gap-2 px-2">
                <Skeleton className="size-4 shrink-0 rounded-xs" />
                <Skeleton className="h-3" style={{ width: `${width}%` }} />
              </div>
            ))}
          </div>
          <div className="flex min-w-0 flex-1 gap-3">
            <Skeleton className="size-8 shrink-0 rounded-full" />
            <div className="flex min-w-0 flex-1 flex-col gap-3 pt-1">
              <Skeleton className="h-3 w-24" />
              <SkeletonText lines={4} />
            </div>
          </div>
        </Stage>
      </Section>

      <Section title="使用规则">
        <Rules>
          <Rule>用 Pending 包住内容：300ms 内到达的不出现骨架；出现后至少停留 400ms，再淡入替换。</Rule>
          <Rule>只用于首次加载。刷新已有内容时保留旧内容，用按钮 loading 或顶部进度条提示，不要退回骨架。</Rule>
          <Rule>Pending 在延迟期间已经把骨架挂上但不可见，先撑住高度，骨架出现时周围不跳。</Rule>
          <Rule kind="dont">不要在骨架上叠 Spinner，也不要给骨架加文字，二选一。</Rule>
          <Rule kind="dont">不要画一个笼统的大方块代替整页，形状不对就失去了「预告版面」的意义。</Rule>
        </Rules>
      </Section>
    </Page>
  ),
}

const WATCHLIST = [
  { name: "贵州茅台", code: "600519", price: "1,523.80", change: "+1.24%", up: true },
  { name: "宁德时代", code: "300750", price: "186.42", change: "-2.07%", up: false },
  { name: "招商银行", code: "600036", price: "35.18", change: "+0.46%", up: true },
  { name: "中芯国际", code: "688981", price: "52.60", change: "-0.85%", up: false },
]

function WatchlistRows() {
  return (
    <div className="flex flex-col">
      {WATCHLIST.map((stock) => (
        <div key={stock.code} className="flex h-12 items-center justify-between border-b border-border-subtle last:border-b-0">
          <div className="flex flex-col">
            <span className="text-control font-medium text-foreground">{stock.name}</span>
            <span className="num text-caption text-faint-foreground">{stock.code}</span>
          </div>
          <div className="flex flex-col items-end">
            <span className="num text-control text-foreground">{stock.price}</span>
            <span className={cn("num text-small", stock.up ? "text-market-up" : "text-market-down")}>{stock.change}</span>
          </div>
        </div>
      ))}
    </div>
  )
}

// 骨架逐行对应真实内容：同样 48px 行高、左两行右两行，内容到达时版面不动
function WatchlistSkeleton() {
  return (
    <div className="flex flex-col">
      {WATCHLIST.map((stock) => (
        <div key={stock.code} className="flex h-12 items-center justify-between border-b border-border-subtle last:border-b-0">
          <div className="flex flex-col gap-1.5">
            <Skeleton className="h-3 w-16" />
            <Skeleton className="h-2.5 w-12" />
          </div>
          <div className="flex flex-col items-end gap-1.5">
            <Skeleton className="h-3 w-14" />
            <Skeleton className="h-2.5 w-10" />
          </div>
        </div>
      ))}
    </div>
  )
}

function LoadPanel({ duration, title, note, run }: { duration: number; title: string; note: string; run: number }) {
  // 初值为 true：挂载即处于加载中，避免先闪一帧内容再进骨架
  const [loading, setLoading] = useState(true)
  useEffect(() => {
    setLoading(true)
    const timer = window.setTimeout(() => setLoading(false), duration)
    return () => window.clearTimeout(timer)
  }, [run, duration])
  return (
    <div className="flex min-w-0 flex-col gap-2">
      <div className="flex items-baseline justify-between">
        <span className="text-control font-medium text-foreground">{title}</span>
        <span className="text-caption text-faint-foreground">{loading ? "加载中" : "已到达"}</span>
      </div>
      <Card className="gap-0 py-1">
        <Pending loading={loading} fallback={<WatchlistSkeleton />}>
          <WatchlistRows />
        </Pending>
      </Card>
      <span className="text-small text-muted-foreground">{note}</span>
    </div>
  )
}

function LoadingComparison() {
  const [run, setRun] = useState(0)
  return (
    <div className="flex w-full flex-col gap-4">
      <div>
        <Button size="sm" variant="primary" icon={<IconRefresh />} onClick={() => setRun((n) => n + 1)}>
          重新模拟
        </Button>
      </div>
      <div className="grid grid-cols-3 gap-4">
        <LoadPanel run={run} duration={150} title="150ms" note="不出现骨架。内容 150ms 后直接淡入，期间区域留白但高度已撑住。" />
        <LoadPanel run={run} duration={800} title="800ms" note="300ms 时骨架淡入，800ms 内容到达，骨架已停留 500ms ≥ 400ms，立即换成内容。" />
        <LoadPanel run={run} duration={3000} title="3s" note="骨架停留约 2.7 秒，光泽持续循环，说明还在加载。" />
      </div>
    </div>
  )
}

export const 加载对比: Story = {
  render: () => (
    <Page
      title="模拟加载"
      lead="模拟首次打开自选列表：三份同样的数据分别在 150ms、800ms、3s 后到达。点「重新模拟」同时开始，对比骨架何时出现、停留多久。骨架与内容都是 220ms ease-enter 淡入；工具栏「动效 → 慢放 ×5」可以看清淡入，300ms 延迟与 400ms 最短停留是计时器，不随慢放变化。"
    >
      <Section title="三种耗时">
        <Stage>
          <LoadingComparison />
        </Stage>
      </Section>
    </Page>
  ),
}
