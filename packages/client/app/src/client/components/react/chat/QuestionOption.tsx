import type { ComponentPropsWithoutRef, ReactNode } from 'react'
import { cn } from '@/lib/utils'

/** 提问卡里的一行：选项、已添加的手写答案、手写输入与复核项。外观只在这个文件里定义。 */
interface RowState {
  /** 已选中，或手写正在进行。 */
  active?: boolean
  /** 手写输入行：没有自己的边框和聚焦环，进行中时由整行描边表示。 */
  outlined?: boolean
}

// shrink-0：行在限高的滚动列里，默认的 flex-shrink 会把两行文字的行压到 min-height，文字溢出、行与行粘在一起。
const row = ({ active, outlined }: RowState) => cn(
  'flex min-h-9 w-full min-w-0 shrink-0 items-center gap-2 rounded-lg border border-transparent px-2.5 py-2 text-left',
  active ? 'bg-sidebar-row-fill-strong' : 'hover:bg-sidebar-row-fill',
  outlined && 'border-border-heavy',
)

export function QuestionOption({ active, outlined, ...props }: Omit<ComponentPropsWithoutRef<'div'>, 'className'> & RowState) {
  return <div {...props} className={row({ active, outlined })} />
}

export function QuestionOptionButton({ active, ...props }: Omit<ComponentPropsWithoutRef<'button'>, 'className' | 'type'> & RowState) {
  return <button {...props} type="button" className={cn(row({ active }), 'focus-ring')} />
}

/** 行首的编号或图标。与首行标题对齐而不是整行居中：有说明时编号会落在两行之间，读起来像说明的序号。 */
export function QuestionOptionMarker({ active = false, children }: { active?: boolean; children: ReactNode }) {
  return <span className={cn('flex size-5 shrink-0 items-center justify-center self-start rounded-full border border-input text-xs font-medium leading-none text-muted-foreground [&>svg]:size-3', active && 'border-transparent bg-foreground text-background')}>{children}</span>
}

export function QuestionOptionLabel({ title, description }: { title: string; description?: string }) {
  return <span className="flex min-w-0 flex-1 flex-col gap-0.5">
    <span className="min-w-0 truncate text-sm font-medium leading-5 text-foreground">{title}</span>
    {description && <span className="min-w-0 text-xs text-muted-foreground [overflow-wrap:anywhere]">{description}</span>}
  </span>
}
