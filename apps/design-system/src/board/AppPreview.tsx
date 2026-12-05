import {
  IconArrowUp,
  IconChartLine,
  IconLayoutSidebar,
  IconMessageCircle,
  IconPaperclip,
  IconPlus,
  IconSearch,
  IconSparkles,
} from "@tabler/icons-react"
import { Button, IconButton } from "../components/Button"
import { cn } from "../lib/cn"
import { CopyButton } from "../patterns/CopyButton"
import { Disclosure } from "../patterns/Disclosure"
import { QuoteTicker } from "../patterns/QuoteTicker"

const SESSIONS = [
  { title: "上周持仓变化整理", time: "刚刚", selected: true },
  { title: "新能源板块资金流向", time: "14:20" },
  { title: "季度复盘提纲", time: "昨天" },
  { title: "可转债条款对比", time: "周一" },
]

/**
 * 用设计系统画出的主窗口示意：侧栏、对话流、输入框。展板与 Storybook 共用。
 * 只是静态示意（加少量真实交互），不是应用代码。
 */
export function AppPreview({ className, compact = false }: { className?: string; compact?: boolean }) {
  return (
    <div className={cn("flex min-h-0 overflow-hidden rounded-xl border border-border bg-background text-foreground shadow-modal", className)}>
      {!compact && (
        <aside className="hidden w-52 shrink-0 flex-col gap-1 border-r border-border-subtle bg-surface p-2 sm:flex">
          <div className="flex h-control-sm items-center gap-1 pl-1">
            <span className="flex gap-1.5 pr-2" aria-hidden>
              <span className="size-2.5 rounded-full bg-border-strong" />
              <span className="size-2.5 rounded-full bg-border-strong" />
              <span className="size-2.5 rounded-full bg-border-strong" />
            </span>
            <span className="flex-1" />
            <IconButton size="sm" label="收起侧栏" icon={<IconLayoutSidebar />} />
          </div>
          <Button variant="ghost" size="md" icon={<IconPlus />} className="justify-start rounded-md px-2">
            新建对话
          </Button>
          <Button variant="ghost" size="md" icon={<IconSearch />} className="justify-start rounded-md px-2 text-muted-foreground">
            搜索
          </Button>
          <div className="mt-2 px-2 text-caption text-faint-foreground">对话</div>
          <nav className="flex flex-col gap-0.5" aria-label="对话列表">
            {SESSIONS.map((s) => (
              <a
                key={s.title}
                href="#"
                onClick={(e) => e.preventDefault()}
                aria-current={s.selected ? "page" : undefined}
                className={cn(
                  "focus-ring flex h-control-md items-center gap-2 rounded-md px-2 text-control hover:bg-hover active:bg-pressed",
                  s.selected ? "bg-selected font-medium text-foreground" : "text-foreground",
                )}
              >
                <IconMessageCircle size={16} aria-hidden className={s.selected ? "text-foreground" : "text-muted-foreground"} />
                <span className="min-w-0 flex-1 truncate">{s.title}</span>
                <span className="num text-caption font-normal text-faint-foreground">{s.time}</span>
              </a>
            ))}
          </nav>
        </aside>
      )}
      <main className="flex min-w-0 flex-1 flex-col">
        <header className="flex h-11 shrink-0 items-center gap-2 border-b border-border-subtle px-4">
          <span className="min-w-0 flex-1 truncate text-control font-medium">上周持仓变化整理</span>
          <span className="inline-flex h-5 items-center gap-1 rounded-full bg-success/12 px-2 text-caption font-medium text-success">
            <span className="size-1.5 rounded-full bg-current" aria-hidden />
            行情已连接
          </span>
        </header>
        <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-hidden px-4 py-4">
          <div className="ml-auto max-w-[78%] rounded-xl bg-muted px-3.5 py-2 text-body">帮我把上周的持仓变化整理成一张表，标出涨跌最大的两只。</div>
          <div className="flex flex-col gap-2">
            <div className="flex items-center gap-1.5 text-small text-faint-foreground">
              <IconSparkles size={14} aria-hidden />
              <span>已完成 · 用时 4.4 秒</span>
            </div>
            <div className="rounded-lg border border-border-subtle p-1">
              <Disclosure title="读取 portfolio.xlsx，查询 4 只股票行情" meta="3 步">
                <p className="text-small text-muted-foreground">读到 128 行持仓记录；行情来自实时数据源，延迟小于 3 秒。</p>
              </Disclosure>
            </div>
            <p className="text-body leading-reading">上周组合整体上涨 0.86%。贵州茅台涨幅最大，宁德时代回撤最多：</p>
            <div className="rounded-lg border border-border px-3 py-1">
              <QuoteTicker intervalMs={1800} />
            </div>
            <div className="flex items-center gap-0.5 text-muted-foreground">
              <CopyButton text="上周组合整体上涨 0.86%。" size="xs" />
              <IconButton size="xs" label="生成图表" icon={<IconChartLine />} />
            </div>
          </div>
        </div>
        <div className="shrink-0 px-3 pb-3">
          <div className="flex flex-col gap-2 rounded-xl border border-border bg-card p-2.5 shadow-raised">
            <span className="px-1 text-body text-faint-foreground">继续追问，或输入 / 使用技能</span>
            <div className="flex items-center gap-1">
              <IconButton size="sm" label="添加附件" icon={<IconPaperclip />} />
              <Button variant="ghost" size="sm" className="text-muted-foreground">
                DeepSeek V4 Flash
              </Button>
              <span className="flex-1" />
              <IconButton size="sm" variant="primary" label="发送" icon={<IconArrowUp />} />
            </div>
          </div>
        </div>
      </main>
    </div>
  )
}
