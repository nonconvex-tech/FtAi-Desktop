import type { ComponentPropsWithoutRef, ReactNode } from 'react'
import { IconChevronRight } from '@tabler/icons-react'
import type { FeatureIcon } from '@ftai/plugin-sdk/features'
import { cn } from '@/lib/utils'

/**
 * 对话执行轨迹里的一行（读取、运行、搜索、思考、委派、交接，以及收起的一组步骤）。行高、间距、灰度、图标大小与展开箭头
 * 只在这个文件里定义，调用处只给内容和状态，不写颜色与字号。
 */

interface TranscriptRowProps {
  /** 收起的一组步骤用 `group`：进行中不额外变淡，因为组头显示的就是当前这一步。 */
  kind?: 'item' | 'group'
  running?: boolean
  /** 失败时只有图标与动词标红，其余文字不变。 */
  error?: boolean
  /** 给了就是可展开的行，行尾带箭头；只给 `onClick` 是点了去别处的行，不带箭头；都不给则不可点。 */
  open?: boolean
  onClick?(): void
  /** 箭头平时只在指针经过或键盘聚焦时出现；生成中有内容可看时常显。 */
  chevronVisible?: boolean
  title?: string
  children: ReactNode
}

export function TranscriptRow({ kind = 'item', running = false, error = false, open, onClick, chevronVisible = false, title, children }: TranscriptRowProps) {
  const state = {
    title,
    'data-transcript-row': '',
    'data-error': error ? '' : undefined,
    className: cn(
      'group/transcript-row flex min-h-5.5 w-fit min-w-0 max-w-full items-baseline gap-1 rounded-sm pr-1 text-chat leading-[1.4] text-muted-foreground',
      running && 'animate-[transcript-row-pulse_1.8s_ease-in-out_infinite] motion-reduce:animate-none',
      running && kind === 'item' && 'text-tertiary',
      onClick && 'focus-ring text-left hover:text-foreground',
    ),
  }
  if (!onClick) return <span {...state}>{children}</span>
  return <button type="button" {...state} aria-expanded={open} onClick={onClick}>
    {children}
    {open !== undefined && <IconChevronRight
      className={cn('size-3 shrink-0 self-center opacity-0 group-hover/transcript-row:opacity-100 group-focus-visible/transcript-row:opacity-100', chevronVisible && 'opacity-100', open && 'rotate-90')}
      aria-hidden="true"
    />}
  </button>
}

/**
 * 行首图标：颜色随行。行内文字按基线对齐、贴着行顶排，行框（1lh）比行的最小高度矮，图标按整行居中会比文字低一点；
 * 所以贴顶后按一个行框的高度居中，与文字中线对齐。
 */
export function TranscriptRowIcon({ icon: Glyph, spinning = false, ...props }: { icon: FeatureIcon; spinning?: boolean; 'data-activity-icon'?: string }) {
  return <Glyph
    className={cn('mt-[calc((1lh-0.875rem)/2)] size-3.5 shrink-0 self-start group-data-error/transcript-row:text-(--transcript-error-foreground)', spinning && 'animate-spin motion-reduce:animate-none')}
    aria-hidden="true"
    {...props}
  />
}

/** 动词前缀（「已读取」「运行失败」）。 */
export function TranscriptRowVerb({ children }: { children: ReactNode }) {
  return <span className="shrink-0 group-data-error/transcript-row:font-medium group-data-error/transcript-row:text-(--transcript-error-foreground)">{children}</span>
}

/**
 * 行的主文字，超长省略。`code` 用于命令、工具名、地址等标识符；`sentence` 用于由小写各段拼成的英文摘要，
 * 句首字母在这里统一大写，中文不受影响。
 */
export function TranscriptRowTitle({ code = false, sentence = false, children }: { code?: boolean; sentence?: boolean; children: ReactNode }) {
  return <span className={cn('min-w-0 max-w-full truncate', code && 'font-mono text-xs', sentence && 'first-letter:uppercase')}>{children}</span>
}

/** 行号范围、步数、耗时等元信息：默认隐去，指针经过或键盘聚焦整行时才显现，始终占位以免行宽跳动；`visible` 常显。 */
export function TranscriptRowMeta({ visible = false, children }: { visible?: boolean; children: ReactNode }) {
  return <span className={cn('shrink-0 tabular-nums', !visible && 'opacity-0 group-hover/transcript-row:opacity-100 group-focus-visible/transcript-row:opacity-100')}>{children}</span>
}

/** 一行连同它的缩略图与展开区：首列放行，末列贴右放缩略图条，其余子元素跨满整行。 */
export function TranscriptRowHost(props: Omit<ComponentPropsWithoutRef<'div'>, 'className'>) {
  return <div {...props} data-transcript-host="" className="grid min-w-0 grid-cols-[minmax(0,1fr)_auto] items-center [&>:not([data-transcript-row],.transcript-thumbs)]:col-span-full" />
}

/** 一条回复里依次排开的正文与过程行：块与块之间 12px，相邻的过程行收到 4px，连续的步骤看起来是一串。 */
export function TranscriptFlow({ children }: { children: ReactNode }) {
  return <div className="space-y-3 [&>[data-transcript-host]+[data-transcript-host]]:-mt-2">{children}</div>
}

/** 单条行的展开区：左侧一条细轨，内容退后半层。 */
export function TranscriptRowDetails({ children }: { children: ReactNode }) {
  return <div data-transcript-details="" className="ml-1 flex min-w-0 flex-col gap-1.5 border-l py-1.5 pl-2.5 text-xs leading-5 text-muted-foreground">{children}</div>
}

/** 一组步骤的展开区：各步骤行依次排列，不缩进。 */
export function TranscriptRowList({ children }: { children: ReactNode }) {
  return <div className="flex min-w-0 flex-col pt-0.5">{children}</div>
}
