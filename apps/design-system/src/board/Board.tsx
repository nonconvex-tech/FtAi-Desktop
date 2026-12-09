import { IconArrowUp, IconChevronDown, IconCopy, IconDeviceFloppy, IconPlus, IconRefresh, IconTrash } from "@tabler/icons-react"
import { useState, type ReactNode } from "react"
import { Button, IconButton } from "../components/Button"
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "../components/DropdownMenu"
import { cn } from "../lib/cn"
import { AsyncButton } from "../patterns/AsyncButton"
import { CopyButton } from "../patterns/CopyButton"
import { QuoteTicker } from "../patterns/QuoteTicker"
import { SettingsSliceBench } from "../slices/SettingsSlice.stories"
import { PluginsSliceBench } from "../slices/PluginsSlice.stories"
import { SubpagesSliceBench } from "../slices/SubpagesSlice.stories"
import { ChatSliceBench } from "../slices/ChatSlice.stories"
import { ChatStreamSliceBench } from "../slices/ChatStreamSlice.stories"
import { RightWorkspaceSliceBench } from "../slices/RightWorkspaceSlice.stories"
import { WatchlistSliceBench } from "../slices/WatchlistSlice.stories"

/*
 * 视觉升级工作台展板：
 * 1. 顶部说明竖切节奏与原则（不做大跃进、不搞清零运动）
 * 2. C 位：样板页对比区（Slices），按真实页面并排对照现状与候选稿
 * 3. 下方：动效与交互手感实验室，聚焦按钮按压、异步等待、弹层触发器稳定性和行情反馈
 */

const wait = (ms: number, fail = false) =>
  new Promise<void>((resolve, reject) => window.setTimeout(() => (fail ? reject(new Error("demo")) : resolve()), ms))

function Band({ id, title, lead, children, className }: { id: string; title: string; lead?: ReactNode; children: ReactNode; className?: string }) {
  return (
    <section id={id} className={cn("border-t border-border px-[max(3vw,16px)] py-[clamp(24px,3.5vw,44px)]", className)}>
      <div className="mx-auto flex max-w-[1380px] flex-col gap-5">
        <div className="flex flex-col gap-1.5">
          <h2 className="text-title font-semibold tracking-tight text-foreground">{title}</h2>
          {lead && <p className="max-w-[720px] text-body text-muted-foreground">{lead}</p>}
        </div>
        {children}
      </div>
    </section>
  )
}

const PRINCIPLES = [
  ["先竖切样板页", "一次只升级一个真实页面，整屏看过认可后再落代码，绝不横切全仓。"],
  ["先定密度与组合层", "整行联动调整标题、说明、控件与紧凑行高，不孤立替换旧类名。"],
  ["及时克制的交互反馈", "按下 60ms 内有回应；300ms 以上才转圈；弹层触发器不做几何缩放。"],
  ["不搞清零运动", "不破坏插件 SDK，不把静态守卫清零当进度；验证通过后再沉淀规范。"],
]

const SLICE_STEPS: { id: "plugins" | "subpages" | "settings" | "chat" | "chat-stream" | "right-workspace" | "market"; num: string; name: string; tag: string; ready?: boolean }[] = [
  { id: "settings", num: "01", name: "设置页", tag: "已定稿", ready: true },
  { id: "plugins", num: "02", name: "插件、设备与助手", tag: "已定稿", ready: true },
  { id: "subpages", num: "02b", name: "内页与子视图", tag: "已定稿", ready: true },
  { id: "chat", num: "03", name: "侧栏与主对话", tag: "已定稿", ready: true },
  { id: "chat-stream", num: "03b", name: "对话流内容区", tag: "已定稿", ready: true },
  { id: "right-workspace", num: "03c", name: "右侧工作区", tag: "已定稿", ready: true },
  { id: "market", num: "04", name: "金融自选视图", tag: "已定稿", ready: true },
]

const DURATIONS: [string, number][] = [
  ["press", 60],
  ["fast", 100],
  ["base", 160],
  ["moderate", 220],
  ["slow", 300],
  ["slower", 450],
]

function MotionPanel() {
  return (
    <div className="grid grid-cols-1 gap-4 lg:grid-cols-[minmax(0,1.15fr)_minmax(0,1fr)]">
      <div className="flex flex-col gap-5 rounded-xl border border-border bg-surface p-6">
        <div className="flex flex-col gap-1">
          <h3 className="text-subtitle font-semibold">按压、异步与弹层触发器对比</h3>
          <p className="text-small text-muted-foreground">
            普通按钮按下 60ms 缩到 97%（图标 92%）并弹簧回弹；带菜单的触发器排除几何缩放，防止弹出菜单跟着抖动。
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-3">
          <Button variant="primary" size="md" icon={<IconPlus />}>
            新建对话
          </Button>
          <Button variant="secondary" size="md">
            取消
          </Button>
          <IconButton size="md" variant="secondary" label="复制" icon={<IconCopy />} />
          <IconButton size="md" variant="primary" label="发送" icon={<IconArrowUp />} />
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button variant="secondary" size="md">
                菜单触发器（不缩放）
                <IconChevronDown />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="start">
              <DropdownMenuItem>重命名会话</DropdownMenuItem>
              <DropdownMenuItem>归档对话</DropdownMenuItem>
              <DropdownMenuItem destructive>删除</DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>

        <div className="flex flex-wrap items-center gap-3 border-t border-border-subtle pt-4">
          <AsyncButton variant="primary" size="md" icon={<IconDeviceFloppy />} successLabel="已保存" action={() => wait(1200)}>
            保存（慢请求）
          </AsyncButton>
          <AsyncButton variant="secondary" size="md" icon={<IconRefresh />} successLabel="已同步" action={() => wait(800, true)}>
            同步（失败重试）
          </AsyncButton>
          <Button variant="destructive-ghost" size="md" icon={<IconTrash />}>
            删除
          </Button>
          <div className="ml-auto flex items-center gap-2 rounded-md border border-border bg-background py-1 pr-1 pl-2.5">
            <code className="text-caption text-muted-foreground">点击复制反馈</code>
            <CopyButton text="pnpm --dir upstream/apps/design-system storybook" />
          </div>
        </div>
      </div>

      <div className="flex flex-col gap-4 rounded-xl border border-border bg-background p-6">
        <div className="flex flex-col gap-2">
          <h3 className="text-subtitle font-semibold">时长刻度与行情反馈</h3>
          <div className="flex flex-col gap-1.5">
            {DURATIONS.map(([name, ms]) => (
              <div key={name} className="grid grid-cols-[64px_minmax(0,1fr)_44px] items-center gap-3">
                <code className="text-caption text-muted-foreground">{name}</code>
                <div className="h-1.5 rounded-full bg-muted">
                  <div className="h-full rounded-full bg-primary" style={{ width: `${(ms / 450) * 100}%` }} />
                </div>
                <span className="num text-right text-caption text-faint-foreground">{ms}ms</span>
              </div>
            ))}
          </div>
        </div>

        <div className="border-t border-border-subtle pt-3">
          <span className="mb-1 block text-caption font-medium text-faint-foreground">行情单元格闪烁（不位移、等宽数字）</span>
          <QuoteTicker />
        </div>
      </div>
    </div>
  )
}

export function Board() {
  const [activeSlice, setActiveSlice] = useState<"plugins" | "subpages" | "settings" | "chat" | "chat-stream" | "right-workspace" | "market">("market")

  return (
    <div className="min-h-dvh bg-background text-foreground">
      <header className="px-[max(5vw,16px)] pt-[clamp(28px,5vw,56px)] pb-8">
        <div className="mx-auto flex max-w-[1240px] flex-col gap-6">
          <div className="flex flex-wrap items-end justify-between gap-6">
            <div className="flex max-w-[680px] flex-col gap-2.5">
              <h1 className="font-semibold tracking-tight text-balance" style={{ fontSize: "clamp(28px, 4vw, 42px)", lineHeight: 1.1 }}>
                FtAi 视觉升级工作台
              </h1>
              <p className="text-subtitle text-muted-foreground">
                先竖切样板页，一页一验收；整屏观感确认后再落代码、再沉淀设计系统。
              </p>
            </div>
            <ol className="flex flex-wrap gap-2">
              {SLICE_STEPS.map((step) => {
                const isCurrent = step.id === activeSlice
                const clickable = true
                return (
                  <li key={step.num}>
                    <button
                      type="button"
                      disabled={!clickable}
                      onClick={() => setActiveSlice(step.id)}
                      className={cn(
                        "flex items-center gap-2 rounded-lg border px-3 py-1.5 text-caption transition-colors",
                        isCurrent
                          ? "border-primary bg-primary-subtle text-link"
                          : clickable
                            ? "cursor-pointer border-border bg-surface text-muted-foreground hover:bg-hover hover:text-foreground"
                            : "cursor-default border-border bg-surface text-muted-foreground opacity-70",
                      )}
                    >
                      <span className="num font-semibold">{step.num}</span>
                      <span className="font-medium text-foreground">{step.name}</span>
                      <span className="text-faint-foreground">· {step.tag}</span>
                    </button>
                  </li>
                )
              })}
            </ol>
          </div>

          <ol className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
            {PRINCIPLES.map(([t, d], i) => (
              <li key={t} className="flex flex-col gap-1 border-t-2 border-foreground/80 pt-2.5">
                <span className="num text-caption text-faint-foreground">0{i + 1}</span>
                <span className="text-control font-semibold text-foreground">{t}</span>
                <span className="text-small text-muted-foreground">{d}</span>
              </li>
            ))}
          </ol>
        </div>
      </header>

      <Band
        id="slices"
        title="样板页对比区"
        lead="每个阶段只盯一个真实页面域：原地瞬切或并排对比「现状基准」与「纯白现代版」，确认浅/深色整屏观感后再落到主应用。"
      >
        {activeSlice === "market" ? (
          <WatchlistSliceBench />
        ) : activeSlice === "right-workspace" ? (
          <RightWorkspaceSliceBench />
        ) : activeSlice === "chat-stream" ? (
          <ChatStreamSliceBench />
        ) : activeSlice === "chat" ? (
          <ChatSliceBench />
        ) : activeSlice === "subpages" ? (
          <SubpagesSliceBench />
        ) : activeSlice === "plugins" ? (
          <PluginsSliceBench />
        ) : (
          <SettingsSliceBench />
        )}
      </Band>

      <Band id="motion" title="动效与交互手感实验室" lead="保留已验证有价值的点击反馈、等待节奏与行情跳动机制，供各样板页按需取用。">
        <MotionPanel />
      </Band>

      <footer className="border-t border-border px-[max(5vw,16px)] py-7">
        <div className="mx-auto flex max-w-[1240px] flex-wrap items-center justify-between gap-3 text-small text-faint-foreground">
          <span>独立沙盒：upstream/apps/design-system · Storybook：pnpm --dir upstream/apps/design-system storybook</span>
          <span>竖切样板页工作台</span>
        </div>
      </footer>
    </div>
  )
}
