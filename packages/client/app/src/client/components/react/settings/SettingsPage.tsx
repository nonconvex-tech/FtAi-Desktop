import { createContext, useContext, type ReactNode } from 'react'
import { IconArrowLeft } from '@tabler/icons-react'
import { useCoreMessages } from '@/composables/react/useCoreMessages'
import { IconButton } from '@ftai/design-system'
import { Tooltip, TooltipContent, TooltipTrigger } from '../ui/Tooltip'

export interface SettingsPageProps {
  title: string
  description?: ReactNode
  back?: boolean
  onBack?: () => void
  titleSuffix?: ReactNode
  action?: ReactNode
  toolbar?: ReactNode
  footer?: ReactNode
  children?: ReactNode
}

/** 二级页退回父页的动作。插件的设置页由插件自己画 SettingsPage，不知道自己挂在哪，由外层给。 */
export const SettingsParentBack = createContext<(() => void) | null>(null)

/** 外层放在插件设置页最前面的卡片（FtAi 功能的启用开关），插件不用画。页面自己声明返回的是插件页内部的详情，不放。 */
export const SettingsPageLead = createContext<ReactNode>(null)

/** 固定页头、滚动内容、底部操作共用 settings-column；页面不得另起列宽或卡片外壳。 */
export function SettingsPage({ title, description, back, onBack, titleSuffix, action, toolbar, footer, children }: SettingsPageProps) {
  const { t } = useCoreMessages(), parentBack = useContext(SettingsParentBack), lead = useContext(SettingsPageLead)
  return <section className="settings-page text-selectable">
    <div className="settings-column settings-page-header">
      <header className="page-heading">
        <div className="page-heading-leading">
          {(back || parentBack) && <Tooltip>
            {/* 页面自己声明返回时以它为准：插件页内部的详情要先回到插件页。 */}
            <TooltipTrigger asChild><IconButton variant="ghost" size="sm" className="page-toolbar-button" label={t('common.back')} onClick={back ? onBack : parentBack ?? undefined} icon={<IconArrowLeft />} /></TooltipTrigger>
            <TooltipContent side="bottom">{t('common.back')}</TooltipContent>
          </Tooltip>}
          <div className="page-heading-copy">
            <div className="page-heading-title-row"><h2 className="page-heading-title text-2xl font-semibold tracking-tight">{title}</h2>{titleSuffix}</div>
            {description && <p className="page-heading-description text-sm leading-5 text-muted-foreground">{description}</p>}
          </div>
        </div>
        {action && <div className="page-heading-actions">{action}</div>}
      </header>
      {toolbar && <div className="settings-page-toolbar">{toolbar}</div>}
    </div>
    <div className="settings-page-scroll"><div className="settings-column settings-page-content">{!back && lead}{children}</div></div>
    {footer && <div className="settings-column settings-page-footer">{footer}</div>}
  </section>
}
