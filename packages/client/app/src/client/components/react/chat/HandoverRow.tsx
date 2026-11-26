import { useState } from 'react'
import { IconArrowsExchange, IconChevronRight } from '@tabler/icons-react'
import { useCoreMessages } from '@/composables/react/useCoreMessages'
import { Markdown } from './Markdown'

/**
 * Orchestrator 模式里两个模型之间的一次交接：规划模型交给执行模型（`exit_plan_mode` 的内容，可能是计划，也可能是复查之后的
 * 反馈或剩余步骤），或执行模型交回（它的报告）。两者都是这一轮轨迹里的一步，随轨迹折叠。交接的内容是模型写给模型的，所以和执行轨迹里的一步同样画成一行次级色的
 * 文字（`.transcript-row`），不用卡片外壳，默认收起，点开按 Markdown 看全文。
 */
export function HandoverRow({ kind, body, cwd, id }: { kind: 'toExecution' | 'toPlanning' | 'toPlanningRequested'; body: string; cwd?: string; id: string }) {
  const { t } = useCoreMessages(), [open, setOpen] = useState(false), title = t('chat.orchestrator.handover.'+kind)
  const icon = <IconArrowsExchange className="transcript-row-icon" aria-hidden="true" />
  return <div className="transcript-row-host my-1" data-handover={id}>
    {body ? <button type="button" className="transcript-row transcript-row-button transcript-item-row" aria-expanded={open} onClick={() => setOpen(!open)}>
      {icon}<span className="transcript-row-title">{title}</span><IconChevronRight className={'transcript-disclosure '+(open ? 'is-open' : '')} aria-hidden="true" />
    </button> : <span className="transcript-row transcript-row-static transcript-item-row">{icon}<span className="transcript-row-title">{title}</span></span>}
    {open && body && <div className="transcript-item-details"><Markdown source={body} cwd={cwd} className="transcript-detail-prose text-muted-foreground/90 font-normal" /></div>}
  </div>
}
