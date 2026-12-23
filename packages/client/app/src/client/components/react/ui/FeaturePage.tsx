import { cn } from '@/lib/utils'
import { forwardRef, type ComponentType, type ReactNode, type UIEventHandler } from 'react'
import { PageColumn } from './PageColumn'
import { PageHeading } from './PageHeading'
import { StatusDot } from './StatusDot'
import { StepDot } from './StepDot'
import { SurfaceCard } from './SurfaceCard'

type Icon = ComponentType<{ className?: string | undefined }>

export interface FeaturePageProps {
  title: string
  description?: ReactNode
  titleSuffix?: ReactNode
  actions?: ReactNode
  /** 页内的二级页传入，在标题左侧显示返回键。 */
  onBack?(): void
  onScroll?: UIEventHandler<HTMLDivElement>
  children?: ReactNode
}

/** 功能页外壳：与设置页共用内容列。内容按用户所处的阶段各走一种布局，用下面这组部件拼。ref 给要记住滚动位置的页面。 */
export const FeaturePage = forwardRef<HTMLDivElement, FeaturePageProps>(function FeaturePage({ title, description, titleSuffix, actions, onBack, onScroll, children }, ref) {
  return <div ref={ref} onScroll={onScroll} className="min-h-0 flex-1 overflow-x-hidden overflow-y-auto overscroll-contain [scrollbar-gutter:stable_both-edges] px-(--settings-content-padding-inline) pt-7 pb-8 text-selectable">
    <PageColumn className="flex flex-col gap-7">
      <PageHeading title={title} description={description} titleSuffix={titleSuffix} actions={actions} {...(onBack && { onBack })} />
      {children}
    </PageColumn>
  </div>
})

/** 卡头的图标：直接放图标，不垫底色块。与 13px 标题的首行居中对齐。 */
export function FeatureBadge({ icon: Icon }: { icon: Icon }) {
  return <span aria-hidden="true" className="-my-px shrink-0 text-primary"><Icon className="size-5" /></span>
}

/** 名字首字的头像，给人、会话、团队和账户。「[运维]张三」这类前缀不算名字。 */
export function FeatureMonogram({ name }: { name: string }) {
  const initial = Array.from(name.replace(/^[[【(（][^\]】)）]*[\]】)）]/, '').trim() || name)[0] ?? '#'
  return <span aria-hidden="true" className="flex size-8.5 shrink-0 items-center justify-center rounded-full border border-(--settings-card-divider) bg-(--settings-row-icon-bg) text-sm font-medium text-muted-foreground">{initial}</span>
}

export interface FeatureIntroProps {
  icon: Icon
  title: string
  description: string
  points: { key: string; icon: Icon; title: string; description: string }[]
  action: ReactNode
}

/** 还没开始用时的首屏：上面左文右操作，下面三列亮点。 */
export function FeatureIntro({ icon, title, description, points, action }: FeatureIntroProps) {
  return <SurfaceCard>
    <div className="flex flex-wrap items-center justify-between gap-4 px-5 py-4">
      <div className="flex min-w-0 flex-1 basis-60 items-start gap-3">
        <FeatureBadge icon={icon} />
        <div className="min-w-0 flex-1">
          <h2 className="text-sm font-semibold text-foreground">{title}</h2>
          <p className="mt-0.5 text-xs leading-5 text-muted-foreground">{description}</p>
        </div>
      </div>
      <div className="flex shrink-0 items-center gap-2">{action}</div>
    </div>
    {points.length > 0 && <ul className="grid gap-5 px-5 py-4 sm:grid-cols-3">
      {points.map(({ key, icon: PointIcon, title: pointTitle, description: pointDescription }) => <li key={key}>
        <PointIcon className="size-4 text-muted-foreground" />
        <p className="mt-2 text-sm font-medium">{pointTitle}</p>
        <p className="mt-0.5 text-xs leading-5 text-muted-foreground">{pointDescription}</p>
      </li>)}
    </ul>}
  </SurfaceCard>
}

export interface FeatureOffCardProps {
  icon?: Icon | undefined
  description: string
  /** 开启后会怎样，逐条写。 */
  notice?: readonly string[]
  action: ReactNode
}

/** 功能关着时的说明卡：这是什么、开启后会怎样、一个开启按钮。应用画的关闭页与自己接管关闭页的插件共用。 */
export function FeatureOffCard({ icon, description, notice = [], action }: FeatureOffCardProps) {
  return <SurfaceCard>
    <div className="flex flex-wrap items-center justify-between gap-4 px-5 py-4">
      <div className="flex min-w-0 flex-1 basis-60 items-start gap-3">
        {icon && <FeatureBadge icon={icon} />}
        <p className="min-w-0 flex-1 text-sm font-medium text-foreground">{description}</p>
      </div>
      {action}
    </div>
    {notice.length > 0 && <ul className="list-disc space-y-2 py-4 pr-5 pl-10 text-xs leading-5 text-muted-foreground">
      {notice.map(point => <li key={point}>{point}</li>)}
    </ul>}
  </SurfaceCard>
}

export interface FeatureStatusProps {
  /** active 是正常运行（绿点），idle 是停着（灰点），attention 要用户处理（整行警示底色）。 */
  tone: 'active' | 'idle' | 'attention'
  title: string
  detail?: string | undefined
  action?: ReactNode
  /** 同一张卡片的下面几行，如 FeatureStats；分隔线由卡片画。 */
  children?: ReactNode
}

/** 正在用时的第一张卡片，回答「现在怎样」。 */
export function FeatureStatus({ tone, title, detail, action, children }: FeatureStatusProps) {
  return <SurfaceCard>
    <div className={cn('flex items-center gap-3 px-5 py-4', tone === 'attention' && 'bg-warning/10')}>
      {tone !== 'attention' && <StatusDot tone={tone === 'active' ? 'success' : 'neutral'} />}
      <div className="min-w-0 flex-1">
        <p className="text-sm font-medium">{title}</p>
        {detail && <p className="mt-0.5 text-xs leading-5 text-muted-foreground">{detail}</p>}
      </div>
      {action}
    </div>
    {children}
  </SurfaceCard>
}

export interface FeatureStatsProps {
  /** 给 onClick 的数字可以点，跳到它代表的内容。 */
  items: { key: string; value: string; label: string; onClick?: (() => void) | undefined }[]
}

/** 卡片里并排的关键数字，说明放数字下面。 */
export function FeatureStats({ items }: FeatureStatsProps) {
  const cell = 'min-w-0 px-4.5 py-3.5 text-left'
  return <div className="grid auto-cols-fr grid-flow-col *:border-(--settings-card-divider) *:not-first:border-l">
    {items.map(({ key, value, label, onClick }) => {
      const body = <>
        <span className="block truncate text-xl font-semibold tracking-tight tabular-nums">{value}</span>
        <span className="mt-0.5 block truncate text-xs text-muted-foreground">{label}</span>
      </>
      return onClick
        ? <button key={key} type="button" className={cn(cell, 'focus-ring -outline-offset-2 hover:bg-(--settings-row-hover-surface) focus-visible:rounded-xl')} onClick={onClick}>{body}</button>
        : <div key={key} className={cell}>{body}</div>
    })}
  </div>
}

export interface FeatureStepsProps {
  steps: { key: string; title: string; hint?: string | undefined; action?: ReactNode }[]
}

/** 用户要按顺序做的几步，能在这里做的那一步把按钮放在行尾。 */
export function FeatureSteps({ steps }: FeatureStepsProps) {
  return <ol className="space-y-3.5">
    {steps.map(({ key, title, hint, action }, index) => <li key={key} className="flex items-center gap-3">
      <StepDot index={index + 1} />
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
  const tile = 'flex flex-col items-start gap-2.5 rounded-xl border border-(--settings-card-border) bg-(--settings-card-bg) px-4 py-3.75 text-left'
  return <div className="grid gap-2.5 sm:grid-cols-3">
    {items.map(({ key, icon: TileIcon, title, description, onClick }) => {
      const body = <>
        <TileIcon className="size-4.5 text-primary" />
        <span>
          <span className="text-sm block font-medium">{title}</span>
          {description && <span className="mt-1 block text-xs leading-5 text-muted-foreground">{description}</span>}
        </span>
      </>
      return onClick
        ? <button key={key} type="button" className={cn(tile, 'focus-ring hover:border-(--settings-control-border-hover) hover:bg-(--settings-row-hover-surface)')} onClick={onClick}>{body}</button>
        : <div key={key} className={tile}>{body}</div>
    })}
  </div>
}
