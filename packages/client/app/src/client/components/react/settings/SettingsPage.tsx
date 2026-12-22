import { createContext, useContext, type ReactNode } from 'react'
import { useCoreMessages } from '@/composables/react/useCoreMessages'
import { cn } from '@/lib/utils'
import { PageBack } from '../ui/PageBack'
import { PageColumn } from '../ui/PageColumn'
import { PageHeading } from '../ui/PageHeading'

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

/**
 * 页头、滚动区与底栏各自在两侧预留同宽的滚动条位置：系统设为常显滚动条时，内容不会比标题偏左。
 * 三者都会裁剪溢出，左右各多留 12px，返回按钮探出列外的部分和控件外侧的聚焦环才完整。
 */
const GUTTER = '-mx-3 px-3 [scrollbar-gutter:stable_both-edges]'

/** 页头与底栏固定，中间内容滚动，三者共用 PageColumn；页面不得另起列宽或卡片外壳。 */
export function SettingsPage({ title, description, back, onBack, titleSuffix, action, toolbar, footer, children }: SettingsPageProps) {
  const { t } = useCoreMessages(), parentBack = useContext(SettingsParentBack), lead = useContext(SettingsPageLead)
  return <section className="flex min-h-0 flex-1 flex-col text-selectable">
    <div className={cn(GUTTER, '-mt-1 shrink-0 overflow-hidden pt-1')}>
      <PageColumn className="pb-5.5">
        {/* 页面自己声明返回时以它为准：插件页内部的详情要先回到插件页。 */}
        {(back || parentBack) && <PageBack onClick={back ? onBack : parentBack ?? undefined}>{t('common.back')}</PageBack>}
        <PageHeading level="h2" title={title} description={description} titleSuffix={titleSuffix} actions={action} />
        {toolbar && <div className="mt-5.5 flex gap-2">{toolbar}</div>}
      </PageColumn>
    </div>
    <div className={cn(GUTTER, 'min-h-0 flex-1 overflow-x-hidden overflow-y-auto overscroll-contain')}>
      <PageColumn className="flex flex-col gap-7">{!back && lead}{children}</PageColumn>
    </div>
    {footer && <div className={cn(GUTTER, '-mb-1 shrink-0 overflow-hidden pb-1')}>
      <PageColumn className="flex justify-end gap-2 pt-5.5">{footer}</PageColumn>
    </div>}
  </section>
}
