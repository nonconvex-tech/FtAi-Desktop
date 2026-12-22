import { forwardRef, type ComponentPropsWithoutRef, type ReactNode } from 'react'
import { IconCheck, IconChevronDown, IconCopy } from '@tabler/icons-react'
import { cn } from '@/lib/utils'
import { Button } from '../ui/Button'

/**
 * 过程行展开后看到的内容：命令、参数、结果与图片。底色、边框、圆角、内边距和字号只在这个文件里定义，
 * 底色与边框和正文里的代码块、表格同一套（`--code-block-*`）。
 */

/** 凹槽卡片，里面依次放可选的 `TranscriptCardHeader` 和若干 `TranscriptCardSection`；`error` 描红边。 */
export function TranscriptCard({ error = false, className, ...props }: ComponentPropsWithoutRef<'div'> & { error?: boolean }) {
  return <div {...props} className={cn('text-selectable min-w-0 overflow-hidden rounded-lg border border-code-block-border bg-code-block', error && 'border-destructive/45', className)} />
}

/** 卡片顶栏：左侧标题与状态，右侧操作。 */
export function TranscriptCardHeader({ children }: { children: ReactNode }) {
  return <div className="flex flex-wrap items-center justify-between gap-2 border-b border-code-block-header-border px-2.5 py-1.5 text-xs">{children}</div>
}

/** 卡片里的一段，相邻两段之间一条发丝线。内容可能很长时由 `className` 限高并在段内滚动。 */
export function TranscriptCardSection({ className, children }: { className?: string; children: ReactNode }) {
  return <section data-transcript-section="" className={cn('min-w-0 border-code-block-header-border px-2.5 py-2 [[data-transcript-section]+&]:border-t', className)}>{children}</section>
}

/** 段落小标题（「参数」「结果」），不随内容一起选中。 */
export function TranscriptCardLabel({ children }: { children: ReactNode }) {
  return <span className="mb-1 block select-none! text-xs font-medium text-tertiary">{children}</span>
}

/** 顶栏里的复制按钮，点过后短暂显示对勾。 */
export function TranscriptCopyButton({ copied, title, children, onCopy }: { copied: boolean; title: string; children: ReactNode; onCopy(): void }) {
  return <Button variant="ghost" size="xs" title={title} onClick={event => { event.stopPropagation(); onCopy() }}>
    {copied ? <IconCheck className="text-success" aria-hidden="true" /> : <IconCopy aria-hidden="true" />}{children}
  </Button>
}

/** 长内容末尾的「展开全部 / 收起」。左侧抵掉按钮自己的内边距，文字与上方内容对齐。 */
export function TranscriptMoreButton({ expanded, children, onToggle }: { expanded: boolean; children: ReactNode; onToggle(): void }) {
  return <Button variant="ghost" size="xs" className="-ml-2 mt-1" aria-expanded={expanded} onClick={event => { event.stopPropagation(); onToggle() }}>
    {children}<IconChevronDown className={cn('transition-transform', expanded && 'rotate-180')} aria-hidden="true" />
  </Button>
}

const TEXT = 'text-selectable min-w-0 cursor-text whitespace-pre-wrap text-xs leading-5 text-muted-foreground [overflow-wrap:anywhere]'
const ERROR = 'text-(--transcript-error-foreground)'

/** 命令输出、参数、返回内容等原文，等宽字体。 */
export const TranscriptCode = forwardRef<HTMLPreElement, ComponentPropsWithoutRef<'pre'> & { error?: boolean }>(function TranscriptCode(
  { error = false, className, ...props }, ref,
) {
  return <pre ref={ref} {...props} className={cn(TEXT, 'font-mono', error && ERROR, className)} />
})

/** 顶栏里的失败标记：与过程行失败时的动词同一种淡红。不用红色 `Badge`：工具失败多由模型自己接着处理，不需要用户马上回应。 */
export function TranscriptErrorLabel({ children }: { children: ReactNode }) {
  return <span className={cn('font-medium', ERROR)}>{children}</span>
}

/** 给人看的说明：`error` 是失败原因，`hint` 是加载中、无输出、已截断这类提示。 */
export function TranscriptText({ tone, children, ...props }: ComponentPropsWithoutRef<'p'> & { tone?: 'error' | 'hint' }) {
  return <p {...props} className={cn(TEXT, tone === 'error' && ERROR, tone === 'hint' && 'text-tertiary')}>{children}</p>
}

/** 工具返回的图片：按原比例显示，限高。 */
export const TRANSCRIPT_IMAGE_CLASS = 'block h-auto max-h-80 w-auto max-w-full self-start rounded-sm border border-code-block-border'
