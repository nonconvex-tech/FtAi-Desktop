import { forwardRef, type ComponentType, type ReactNode, type UIEventHandler } from 'react'
import { PageHeading } from './PageHeading'

type Icon = ComponentType<{ className?: string | undefined }>

export interface FeaturePageProps {
  title: string
  description?: ReactNode
  titleSuffix?: ReactNode
  actions?: ReactNode
  onScroll?: UIEventHandler<HTMLDivElement>
  children?: ReactNode
}

/** 功能页外壳：与设置页共用内容列。内容按用户所处的阶段各走一种布局，用下面这组部件拼。ref 给要记住滚动位置的页面。 */
export const FeaturePage = forwardRef<HTMLDivElement, FeaturePageProps>(function FeaturePage({ title, description, titleSuffix, actions, onScroll, children }, ref) {
  return <div ref={ref} onScroll={onScroll} className="feature-page text-selectable">
    <div className="settings-column feature-page-content">
      <PageHeading title={title} description={description} titleSuffix={titleSuffix} actions={actions} />
      {children}
    </div>
  </div>
})

export function FeatureBadge({ icon: Icon }: { icon: Icon }) {
  return <span className="flex size-10 shrink-0 items-center justify-center rounded-2xl bg-primary/10 text-primary"><Icon className="size-5" /></span>
}

/** 名字首字的头像，给人、会话、团队和账户。「[运维]张三」这类前缀不算名字。 */
export function FeatureMonogram({ name }: { name: string }) {
  const initial = Array.from(name.replace(/^[[【(（][^\]】)）]*[\]】)）]/, '').trim() || name)[0] ?? '#'
  return <span aria-hidden="true" className="flex size-9 shrink-0 items-center justify-center rounded-2xl bg-muted text-sm font-medium text-muted-foreground">{initial}</span>
}

export interface FeatureIntroProps {
  icon: Icon
  title: string
  description: string
  points: { key: string; icon: Icon; title: string; description: string }[]
  action: ReactNode
}

/** 还没开始用时的首屏：说清这是什么、数据怎么处理，给一个主操作（依赖本机环境的功能可并列一个 outline 检查按钮）。 */
export function FeatureIntro({ icon, title, description, points, action }: FeatureIntroProps) {
  return <section className="settings-card"><div className="p-6">
    <FeatureBadge icon={icon} />
    <h2 className="mt-4 text-base font-semibold tracking-tight">{title}</h2>
    <p className="mt-1 text-sm leading-6 text-muted-foreground">{description}</p>
    <ul className="mt-6 grid gap-5 sm:grid-cols-3">
      {points.map(({ key, icon: PointIcon, title: pointTitle, description: pointDescription }) => <li key={key}>
        <PointIcon className="size-4 text-muted-foreground" />
        <p className="mt-2 text-sm font-medium">{pointTitle}</p>
        <p className="mt-0.5 text-xs leading-5 text-muted-foreground">{pointDescription}</p>
      </li>)}
    </ul>
    <div className="mt-6">{action}</div>
  </div></section>
}

export interface FeatureStatusProps {
  /** active 是正常运行（绿点），idle 是停着（灰点），attention 要用户处理（整行警示底色）。 */
  tone: 'active' | 'idle' | 'attention'
  title: string
  detail?: string | undefined
  action?: ReactNode
  /** 同一张卡片的下面几行，如 FeatureStats；分隔线由 .settings-card 补。 */
  children?: ReactNode
}

/** 正在用时的第一张卡片，回答「现在怎样」。 */
export function FeatureStatus({ tone, title, detail, action, children }: FeatureStatusProps) {
  return <section className="settings-card">
    <div className={`flex items-center gap-3 px-5 py-4 ${tone === 'attention' ? 'settings-row-attention' : ''}`}>
      {tone !== 'attention' && <span aria-hidden="true" className={`size-2 shrink-0 rounded-full ${tone === 'active' ? 'bg-success' : 'bg-muted-foreground/50'}`} />}
      <div className="min-w-0 flex-1">
        <p className="text-sm font-medium">{title}</p>
        {detail && <p className="mt-0.5 text-xs leading-5 text-muted-foreground">{detail}</p>}
      </div>
      {action}
    </div>
    {children}
  </section>
}

export interface FeatureStatsProps {
  /** 给 onClick 的数字可以点，跳到它代表的内容。 */
  items: { key: string; value: string; label: string; onClick?: (() => void) | undefined }[]
}

/** 卡片里并排的关键数字，说明放数字下面。 */
export function FeatureStats({ items }: FeatureStatsProps) {
  const cell = 'min-w-0 border-border/60 px-5 py-4 text-left [&+&]:border-l'
  return <div className="grid auto-cols-fr grid-flow-col">
    {items.map(({ key, value, label, onClick }) => {
      const body = <>
        <span className="block truncate text-xl font-semibold tracking-tight tabular-nums">{value}</span>
        <span className="mt-0.5 block truncate text-xs text-muted-foreground">{label}</span>
      </>
      return onClick
        ? <button key={key} type="button" className={`${cell} soft-ring hover:bg-accent focus-visible:soft-ring-active`} onClick={onClick}>{body}</button>
        : <div key={key} className={cell}>{body}</div>
    })}
  </div>
}

export interface FeatureStepsProps {
  steps: { key: string; title: string; hint?: string | undefined; action?: ReactNode }[]
}

/** 用户要按顺序做的几步，能在这里做的那一步把按钮放在行尾。 */
export function FeatureSteps({ steps }: FeatureStepsProps) {
  return <ol className="space-y-4">
    {steps.map(({ key, title, hint, action }, index) => <li key={key} className="flex items-center gap-3">
      <span className="flex size-6 shrink-0 items-center justify-center rounded-full bg-muted text-xs font-medium tabular-nums text-muted-foreground">{index + 1}</span>
      <div className="min-w-0 flex-1">
        <p className="text-sm">{title}</p>
        {hint && <p role="alert" className="mt-0.5 text-xs leading-5 text-muted-foreground">{hint}</p>}
      </div>
      {action}
    </li>)}
  </ol>
}

export interface FeatureTilesProps {
  /** 给 onClick 的块可以点，如点一下就发出去的问题；不给的只作说明。 */
  items: { key: string; icon: Icon; title: string; description?: string | undefined; onClick?: (() => void) | undefined }[]
}

/** 并排的三块：能直接做的事，或这个功能的几种用法。 */
export function FeatureTiles({ items }: FeatureTilesProps) {
  const tile = 'flex flex-col gap-3 rounded-surface border border-border/70 bg-card p-4 text-left'
  return <div className="grid gap-3 sm:grid-cols-3">
    {items.map(({ key, icon: TileIcon, title, description, onClick }) => {
      const body = <>
        <TileIcon className="size-5 text-primary" />
        <span>
          <span className="block text-sm font-medium leading-5">{title}</span>
          {description && <span className="mt-1 block text-xs leading-5 text-muted-foreground">{description}</span>}
        </span>
      </>
      return onClick
        ? <button key={key} type="button" className={`${tile} soft-ring hover:bg-accent focus-visible:soft-ring-active`} onClick={onClick}>{body}</button>
        : <div key={key} className={tile}>{body}</div>
    })}
  </div>
}
