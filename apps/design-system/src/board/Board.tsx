import { IconArrowUp, IconCopy, IconDeviceFloppy, IconPlus, IconRefresh, IconTrash } from "@tabler/icons-react"
import type { ReactNode } from "react"
import { Button, IconButton, Toaster, cn } from "@ftai/design-system"
import { useToastDemo } from "../docs/toast-demo"
import { AsyncButton } from "../patterns/AsyncButton"
import { AppPreview } from "./AppPreview"
import { ComponentWall } from "./ComponentWall"

/*
 * 展板：一页看完目标设计系统。版式像挂在工作室墙上的规范板：顶部标题与关键数字，
 * 下面一整幅用系统画出的主窗口（浅色与深色并排），再往下是颜色、文字、形状、动效、组件与迁移路线。
 * 全部用设计系统自己的 token 与组件画，展板本身就是一次验收。
 */

const wait = (ms: number, fail = false) =>
  new Promise<void>((resolve, reject) => window.setTimeout(() => (fail ? reject(new Error("demo")) : resolve()), ms))

function Band({ id, title, lead, children, className }: { id: string; title: string; lead?: ReactNode; children: ReactNode; className?: string }) {
  return (
    <section id={id} className={cn("border-t border-border px-[max(5vw,16px)] py-[clamp(28px,4vw,56px)]", className)}>
      <div className="mx-auto flex max-w-[1240px] flex-col gap-6">
        <div className="flex flex-col gap-1.5">
          <h2 className="text-title font-semibold tracking-tight text-foreground">{title}</h2>
          {lead && <p className="max-w-[680px] text-body text-muted-foreground">{lead}</p>}
        </div>
        {children}
      </div>
    </section>
  )
}

const FIGURES = [
  ["87", "全局 token", "现状 312"],
  ["7 · 4", "时长 · 曲线", "现状 11 · 8"],
  ["5", "控件高度档", "现状 11"],
  ["≥ 3:1", "焦点环对比度", "现状约 1.3:1"],
]

const PRINCIPLES = [
  ["内容是主角", "中性色撑起结构，只有一个强调蓝。"],
  ["层级靠明度", "五层表面、三档描边，阴影只给浮起的层。"],
  ["点击被接住", "100ms 内可见回应，快请求不闪 spinner。"],
  ["动效解释变化", "只动位移与透明度，hover 与键盘不动画。"],
  ["一处定义", "三层 token，写错的类在构建期就不生效。"],
]

const GRAYS = Array.from({ length: 12 }, (_, i) => i + 1)
const SEMANTIC = [
  ["primary", "bg-primary", "主操作"],
  ["success", "bg-success", "成功"],
  ["warning", "bg-warning", "警告"],
  ["destructive", "bg-destructive", "错误"],
  ["info", "bg-info", "信息"],
  ["market-up", "bg-market-up", "上涨"],
  ["market-down", "bg-market-down", "下跌"],
]
const TYPE = [
  ["headline", "text-headline font-semibold", "24/32", "能力中心"],
  ["title", "text-title font-semibold", "20/28", "连接你的数据源"],
  ["subtitle", "text-subtitle font-semibold", "16/24", "自动更新"],
  ["body", "text-body", "14/22", "帮我整理上周的持仓变化。"],
  ["control", "text-control font-medium", "13/18", "新建对话"],
  ["small", "text-small text-muted-foreground", "12/18", "上次同步于 3 分钟前"],
  ["caption", "text-caption text-faint-foreground", "11/16", "14:32 · 12 个文件"],
]
const DURATIONS: [string, number][] = [
  ["press", 60],
  ["fast", 100],
  ["base", 160],
  ["moderate", 220],
  ["slow", 300],
  ["slower", 450],
]
const PHASES = [
  ["token 换值不换名", "应用直接引入设计系统的 tokens.css，旧名保留为别名；SDK 公开的 token 名不变。"],
  ["基础组件内置交互", "Button 按压与 loading，新增 Spinner、Badge、Skeleton、Tabs 等并从 SDK 导出。"],
  ["替换手写与守卫棘轮", "替换 156 处手写 spinner、49 处插件手写按钮；风格守卫按文件计数只减不增。"],
  ["清理与收尾", "组件级 token 回到组件旁，旧尺寸别名下线，自选插件最后分阶段迁移。"],
]

function ColorPanel() {
  return (
    <div className="flex flex-col gap-4">
      {(["", "dark"] as const).map((t) => (
        <div key={t || "light"} className={cn(t, "grid grid-cols-12 gap-1 rounded-lg bg-background p-3")}>
          {GRAYS.map((g) => (
            <div key={g} className="h-10 rounded-sm border border-border-subtle" style={{ background: `var(--gray-${g})` }} title={`gray-${g}`} />
          ))}
        </div>
      ))}
      <div className="grid grid-cols-4 gap-2 sm:grid-cols-7">
        {SEMANTIC.map(([name, cls, use]) => (
          <div key={name} className="flex flex-col gap-1">
            <div className={cn("h-10 rounded-md", cls)} />
            <span className="text-caption text-foreground">{use}</span>
            <code className="truncate text-caption text-faint-foreground">{name}</code>
          </div>
        ))}
      </div>
      <div className="flex flex-wrap gap-2">
        {[
          ["bg-hover", "hover 4.5%"],
          ["bg-selected", "选中 7%"],
          ["bg-pressed", "按下 9%"],
        ].map(([cls, label]) => (
          <span key={cls} className={cn("inline-flex h-control-sm items-center rounded-md px-2.5 text-control", cls)}>
            {label}
          </span>
        ))}
      </div>
    </div>
  )
}

function TypePanel() {
  return (
    <div className="flex flex-col">
      {TYPE.map(([name, cls, spec, sample]) => (
        <div key={name} className="flex items-baseline gap-4 border-b border-border-subtle py-2 last:border-b-0">
          <span className="w-16 shrink-0 text-caption text-faint-foreground">{name}</span>
          <span className="num w-12 shrink-0 text-caption text-faint-foreground">{spec}</span>
          <span className={cn("min-w-0 truncate text-foreground", cls)}>{sample}</span>
        </div>
      ))}
    </div>
  )
}

function ShapePanel() {
  return (
    <div className="grid grid-cols-1 gap-6 md:grid-cols-3">
      <div className="flex flex-col gap-3">
        <h3 className="text-control font-semibold">控件高度</h3>
        <div className="flex items-end gap-2">
          {[24, 28, 32, 36, 40].map((h) => (
            <div key={h} className="flex flex-col items-center gap-1">
              <div className="w-8 rounded-sm bg-primary-subtle" style={{ height: h }} />
              <span className="num text-caption text-faint-foreground">{h}</span>
            </div>
          ))}
        </div>
      </div>
      <div className="flex flex-col gap-3">
        <h3 className="text-control font-semibold">圆角（同心嵌套）</h3>
        <div className="flex items-end gap-3">
          {[
            ["rounded-xs", 4],
            ["rounded-sm", 6],
            ["rounded-md", 8],
            ["rounded-lg", 12],
            ["rounded-xl", 16],
          ].map(([cls, px]) => (
            <div key={cls} className="flex flex-col items-center gap-1">
              <div className={cn("size-9 border border-border-strong bg-muted", cls as string)} />
              <span className="num text-caption text-faint-foreground">{px}</span>
            </div>
          ))}
        </div>
      </div>
      <div className="flex flex-col gap-3">
        <h3 className="text-control font-semibold">阴影只给浮起的层</h3>
        <div className="flex gap-3">
          {[
            ["shadow-raised", "raised"],
            ["shadow-overlay", "overlay"],
            ["shadow-modal", "modal"],
          ].map(([cls, name]) => (
            <div key={cls} className={cn("flex h-14 flex-1 items-end rounded-lg bg-popover p-2 text-caption text-faint-foreground", cls)}>
              {name}
            </div>
          ))}
        </div>
      </div>
    </div>
  )
}

function MotionPanel() {
  return (
    <div className="grid grid-cols-1 gap-4 lg:grid-cols-[minmax(0,1.1fr)_minmax(0,1fr)]">
      <div className="flex flex-col gap-5 rounded-xl border border-border bg-surface p-6">
        <div className="flex flex-col gap-1">
          <h3 className="text-subtitle font-semibold">按住试试</h3>
          <p className="text-small text-muted-foreground">按下 60ms 缩到 97%（图标 92%），底色深一档；松开 160ms 弹簧回弹。异步操作超过 300ms 才出现 spinner。</p>
        </div>
        <div className="flex flex-wrap items-center gap-3">
          <Button variant="primary" size="lg" icon={<IconPlus />}>
            新建工作区
          </Button>
          <Button variant="secondary" size="lg">
            取消
          </Button>
          <IconButton size="lg" variant="secondary" label="复制" icon={<IconCopy />} />
          <IconButton size="lg" variant="primary" label="发送" icon={<IconArrowUp />} />
        </div>
        <div className="flex flex-wrap items-center gap-3 border-t border-border-subtle pt-5">
          <AsyncButton variant="primary" icon={<IconDeviceFloppy />} successLabel="已保存" action={() => wait(1200)}>
            保存
          </AsyncButton>
          <AsyncButton variant="secondary" icon={<IconRefresh />} successLabel="已同步" action={() => wait(800, true)}>
            同步（会失败）
          </AsyncButton>
          <Button variant="destructive-ghost" icon={<IconTrash />}>
            删除
          </Button>
        </div>
      </div>
      <div className="flex flex-col gap-3 rounded-xl border border-border p-6">
        <h3 className="text-subtitle font-semibold">时长与曲线</h3>
        <div className="flex flex-col gap-2">
          {DURATIONS.map(([name, ms]) => (
            <div key={name} className="grid grid-cols-[64px_minmax(0,1fr)_48px] items-center gap-3">
              <code className="text-caption text-muted-foreground">{name}</code>
              <div className="h-1.5 rounded-full bg-muted">
                <div className="h-full rounded-full bg-primary" style={{ width: `${(ms / 450) * 100}%` }} />
              </div>
              <span className="num text-right text-caption text-faint-foreground">{ms}ms</span>
            </div>
          ))}
        </div>
        <ul className="mt-2 grid grid-cols-2 gap-x-4 gap-y-1.5 text-small text-muted-foreground">
          <li>
            <code className="text-foreground">enter</code> 进场与落位
          </li>
          <li>
            <code className="text-foreground">exit</code> 退场，短一档
          </li>
          <li>
            <code className="text-foreground">move</code> 同屏位移与尺寸
          </li>
          <li>
            <code className="text-foreground">spring</code> 落定，约 4% 过冲
          </li>
        </ul>
        <p className="mt-auto text-caption text-faint-foreground">hover、键盘高亮与键盘触发的操作：0ms。系统「减少动态效果」时位移与缩放归零，只留淡入淡出。</p>
      </div>
    </div>
  )
}

export function Board() {
  const toasts = useToastDemo()
  return (
    <div className="min-h-dvh bg-background text-foreground">
      <header className="px-[max(5vw,16px)] pt-[clamp(28px,5vw,64px)] pb-8">
        <div className="mx-auto flex max-w-[1240px] flex-wrap items-end justify-between gap-6">
          <div className="flex max-w-[620px] flex-col gap-3">
            {/* 展板标题是海报尺度，不属于应用字阶 */}
            <h1 className="font-semibold tracking-tight text-balance" style={{ fontSize: "clamp(32px, 4.4vw, 48px)", lineHeight: 1.08 }}>
              FtAi 设计系统
            </h1>
            <p className="text-subtitle text-muted-foreground">渐进式视觉升级的目标：简洁、现代，每次操作都有及时、克制的回应。</p>
          </div>
          <dl className="grid grid-cols-2 gap-x-8 gap-y-3 sm:grid-cols-4">
            {FIGURES.map(([v, k, was]) => (
              <div key={k} className="flex flex-col">
                <dt className="order-2 text-small text-muted-foreground">{k}</dt>
                <dd className="num order-1 text-title font-semibold text-foreground">{v}</dd>
                <dd className="order-3 text-caption text-faint-foreground">{was}</dd>
              </div>
            ))}
          </dl>
        </div>
      </header>

      <div className="px-[max(5vw,16px)] pb-[clamp(28px,4vw,56px)]">
        <div className="mx-auto grid max-w-[1240px] grid-cols-1 gap-4 xl:grid-cols-2">
          <AppPreview className="h-[620px]" />
          <div className="dark">
            <AppPreview className="h-[620px]" />
          </div>
        </div>
      </div>

      <Band id="principles" title="五条原则">
        <ol className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-5">
          {PRINCIPLES.map(([t, d], i) => (
            <li key={t} className="flex flex-col gap-1.5 border-t-2 border-foreground pt-3">
              <span className="num text-caption text-faint-foreground">{i + 1}</span>
              <span className="text-body font-semibold">{t}</span>
              <span className="text-small text-muted-foreground">{d}</span>
            </li>
          ))}
        </ol>
      </Band>

      <Band id="color-type" title="颜色与文字" lead="12 阶无彩度灰撑起全部结构，深色整条翻转；语义色只出现在状态上，行情红涨绿跌单独成组。7 档语义字号，按角色取。">
        <div className="grid grid-cols-1 gap-8 lg:grid-cols-2">
          <ColorPanel />
          <TypePanel />
        </div>
      </Band>

      <Band id="shape" title="尺寸、圆角与层级" lead="4px 网格，控件高度 24–40 五档，默认 32。圆角按同心原则嵌套，按钮保持胶囊形。内容区卡片靠描边，阴影只有三档。">
        <ShapePanel />
      </Band>

      <Band id="motion" title="动效与反馈" lead="动效用来解释变化：从哪来、到哪去、操作有没有被接住。">
        <MotionPanel />
      </Band>

      <Band id="components" title="组件" lead="参考实现，全部可以操作。完整的状态、尺寸与动效参数在 Storybook 的组件页。">
        <ComponentWall toast={toasts.show} />
      </Band>

      <Band id="roadmap" title="渐进迁移" lead="换值不换名，先让全局观感变化，再让基础组件带上交互，最后清理手写实现。">
        <ol className="grid grid-cols-1 gap-3 md:grid-cols-2 lg:grid-cols-4">
          {PHASES.map(([t, d], i) => (
            <li key={t} className="flex flex-col gap-2 rounded-lg border border-border p-5">
              <span className="num grid size-7 place-items-center rounded-full bg-primary-subtle text-control font-semibold text-link">{i + 1}</span>
              <span className="text-body font-semibold">{t}</span>
              <span className="text-small text-muted-foreground">{d}</span>
            </li>
          ))}
        </ol>
      </Band>

      <Toaster toasts={toasts.toasts} onDismiss={toasts.dismiss} />
      <footer className="border-t border-border px-[max(5vw,16px)] py-8">
        <div className="mx-auto flex max-w-[1240px] flex-wrap items-center justify-between gap-3 text-small text-faint-foreground">
          <span>源码：upstream/apps/design-system · Storybook：pnpm --dir upstream/apps/design-system storybook</span>
          <span>2026-12-05 草案</span>
        </div>
      </footer>
    </div>
  )
}
