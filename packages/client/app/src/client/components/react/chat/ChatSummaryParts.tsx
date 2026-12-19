import type { ChatSummaryRowProps, ChatSummarySectionProps } from '@ftai/plugin-sdk/app'
import { forwardRef, type ButtonHTMLAttributes } from 'react'
import { Button } from '@/components/react/ui/Button'
import { Spinner } from '@/components/react/ui/Spinner'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/react/ui/Tooltip'
import { cn } from '@/lib/utils'
import { IconChevronUp, IconDots } from '@tabler/icons-react'
import { useCoreMessages } from '@/composables/react/useCoreMessages'

/** 沿用卡片内展开，查看其余条目不会切换右侧工作区。 */
export function ExpandRow({ expanded, onToggle }: { expanded: boolean; onToggle(): void }) {
  const { t } = useCoreMessages()
  return <ChatSummaryRowButton icon={expanded ? IconChevronUp : IconDots} label={t(expanded ? 'chat.summary.showLess' : 'chat.summary.showAll')} aria-expanded={expanded} onClick={onToggle} />
}

/** 摘要卡片的一个区块：卡片按区块画分隔线，区块自己不带外边框。 */
export function ChatSummarySection({ title, count, action, children }: ChatSummarySectionProps) {
  return <section className="chat-summary-section">
    <header className="chat-summary-section-head">
      <h3 className="min-w-0 truncate font-medium">{title}</h3>
      {count !== undefined && <span className="shrink-0 tabular-nums text-muted-foreground">{count}</span>}
      {action && <span className="ms-auto flex shrink-0 items-center">{action}</span>}
    </header>
    {children}
  </section>
}

/**
 * 摘要卡片里的一行。不能点的行没有悬停底色，不做成按钮。
 *
 * 带行尾操作（`action`）时，行主体与操作是并列的两个控件，不互相嵌套：回车与点击各落各的，点操作不触发整行。
 */
export function ChatSummaryRow({ icon, label, meta, title, onClick, action }: ChatSummaryRowProps) {
  const body = <ChatSummaryRowBody icon={icon} label={label} meta={meta} />
  if (!action) {
    if (!onClick) return <div className="chat-summary-row" title={title}>{body}</div>
    return <ChatSummaryRowButton icon={icon} label={label} meta={meta} title={title} onClick={onClick} />
  }
  // 悬停底色画在整行外壳上：指针移到行尾操作上时，这一行仍是高亮的。`title` 只挂在行主体上，免得悬停操作时
  // 原生提示与操作的 tooltip 叠在一起。
  const main = onClick
    ? <button type="button" className="chat-summary-row focus-ring min-w-0 flex-1 text-left" title={title} onClick={onClick}>{body}</button>
    : <div className="chat-summary-row min-w-0 flex-1" title={title}>{body}</div>
  return <div className={cn('group/summary-row flex items-center rounded-lg', onClick && 'hover:bg-accent')}>
    {main}
    <ChatSummaryRowAction {...action} />
  </div>
}

function ChatSummaryRowBody({ icon: Icon, label, meta }: Pick<ChatSummaryRowProps, 'icon' | 'label' | 'meta'>) {
  return <>
    <Icon className="size-4 shrink-0 text-muted-foreground" />
    <span className="chat-summary-row-label">{label}</span>
    {meta !== undefined && <span className="chat-summary-row-meta shrink-0 text-xs tabular-nums text-muted-foreground">{meta}</span>}
  </>
}

/**
 * 整行可点的一行。应用自己的区块要拿一行当菜单的触发控件（如「产出」的打开方式），所以转发 ref 与其余属性；
 * 不进插件契约，插件仍用 ChatSummaryRow。
 */
export const ChatSummaryRowButton = forwardRef<HTMLButtonElement, Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'children'> & Pick<ChatSummaryRowProps, 'icon' | 'label' | 'meta'>>(
  function ChatSummaryRowButton({ icon, label, meta, className, ...rest }, ref) {
    return <button ref={ref} type="button" className={cn('chat-summary-row focus-ring w-full text-left hover:bg-accent', className)} {...rest}>
      <ChatSummaryRowBody icon={icon} label={label} meta={meta} />
    </button>
  },
)

/**
 * 行尾操作：24px 纯图标按钮配 tooltip，`label` 同时是 tooltip 与读屏名。
 *
 * 一直在 DOM 与 Tab 顺序里、始终占着位置（显现时行内文字不跳），只是平时透明：悬停这一行、行里有键盘焦点时显现，
 * 鼠标点过留下的焦点不算（同侧栏的行尾按钮）。进行中（`busy`）一直显现、转圈并禁用，指针移走也看得到它在转、点不了第二次。
 */
function ChatSummaryRowAction({ icon: Icon, label, onClick, busy = false }: NonNullable<ChatSummaryRowProps['action']>) {
  return <Tooltip>
    <TooltipTrigger asChild>
      <Button
        variant="ghost"
        size="icon-xs"
        className={cn(
          'icon-button-tertiary me-1 shrink-0',
          !busy && 'opacity-0 group-hover/summary-row:opacity-100 group-has-[:focus-visible]/summary-row:opacity-100',
        )}
        aria-label={label}
        disabled={busy}
        onClick={onClick}
      >
        {busy ? <Spinner /> : <Icon />}
      </Button>
    </TooltipTrigger>
    <TooltipContent>{label}</TooltipContent>
  </Tooltip>
}
