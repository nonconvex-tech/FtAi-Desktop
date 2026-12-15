import { useEffect, useId, useRef, useState, useSyncExternalStore } from 'react'
import { IconInfoCircle } from '@tabler/icons-react'
import { useStore } from 'zustand'
import { useCoreMessages } from '@/composables/react/useCoreMessages'
import { openDialogs } from '@/lib/open-dialogs'
import type { ReactApplication } from '@/stores/react/application'
import { Button } from './ui/Button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from './ui/Dialog'
import { HoverCard, HoverCardContent, HoverCardTrigger } from './ui/HoverCard'

/** 详情留在本机。除了悬停，键盘聚焦和触屏轻点也能查看；打开卡片不移动选择按钮。 */
function ActivityDetails() {
  const { t } = useCoreMessages()
  const [open, setOpen] = useState(false)
  const id = useId()
  const sections = [
    [t('settings.general.activity.fieldsTitle'), t('settings.general.activity.fields')],
    [t('settings.general.activity.frequencyTitle'), t('settings.general.activity.frequency')],
    [t('settings.general.activity.retentionTitle'), t('settings.general.activity.retention')],
  ] as const
  return <HoverCard open={open} onOpenChange={setOpen} openDelay={200} closeDelay={140}>
    <HoverCardTrigger asChild onFocus={event => { event.preventDefault(); setOpen(true) }}>
      <Button variant="ghost" size="xs" className="-ml-2 gap-1 px-2 text-muted-foreground" aria-describedby={id}
        onClick={() => setOpen(true)} onPointerDown={event => { if (event.pointerType === 'touch') setOpen(true) }}>
        <IconInfoCircle aria-hidden="true" />{t('settings.general.activity.details')}
      </Button>
    </HoverCardTrigger>
    {/* 读屏说明保留在模态内部，不依赖 Portal 是否已挂载或被隐藏。 */}
    <span id={id} hidden>{sections.map(([label, text]) => `${label}: ${text}`).join(' ')} {t('settings.general.activity.choice')}</span>
    <HoverCardContent side="top" align="end" sideOffset={8} role="tooltip"
      className="cap-hover-card window-no-drag-clip pointer-events-auto max-h-(--radix-hover-card-content-available-height) space-y-2 overflow-y-auto overscroll-contain text-xs leading-5 animate-none!">
      {sections.map(([label, text]) => <div key={label}>
        <p className="font-semibold text-foreground">{label}</p>
        <p className="text-muted-foreground">{text}</p>
      </div>)}
      <p className="text-muted-foreground">{t('settings.general.activity.choice')}</p>
    </HoverCardContent>
  </HoverCard>
}

/** 只在主窗口可操作且还没做过选择时询问。让位于登录、公告和其他模态，不把程序撤下误记为拒绝。 */
export function ActivityConsent({ app, focused }: { app: ReactApplication; focused: boolean }) {
  const { t } = useCoreMessages()
  const { needsConsent, status } = useStore(app.activity.store)
  const dialogs = useSyncExternalStore(openDialogs.subscribe, openDialogs.count)
  const [open, setOpen] = useState(false)
  const heading = useRef<HTMLHeadingElement>(null)
  useEffect(() => {
    if (open) {
      // DialogContent 也会登记自己，不能用 count === 0 持续控制可见性。
      if (dialogs > 1 || !needsConsent) setOpen(false)
      return
    }
    if (!needsConsent || status !== 'ready' || !focused || dialogs !== 0) return
    // 跳过登录后可能立即进入模型配置。等当前的设置导航和其他弹层完成再确认，不依赖绘制帧。
    const pending = window.setTimeout(() => { if (openDialogs.count() === 0) setOpen(true) }, 0)
    return () => window.clearTimeout(pending)
  }, [needsConsent, status, focused, open, dialogs])

  if (!open || !needsConsent) return null
  const saving = status === 'saving'
  async function choose(enabled: boolean) {
    if (app.activity.store.getState().status !== 'ready') return
    await app.activity.setEnabled(enabled, true)
    if (app.activity.store.getState().status === 'saveFailed') {
      app.foundation.notices.showNotice('error', t('settings.general.activity.promptFailed'))
    }
  }
  // 仅同意按钮可传 true；Esc、遮罩、关闭键和「不参与」共享拒绝路径。初始焦点不落在同意上。
  return <Dialog open onOpenChange={value => { if (!value) void choose(false) }}>
    <DialogContent className="max-w-md" onOpenAutoFocus={event => { event.preventDefault(); heading.current?.focus() }}>
      <DialogHeader className="gap-y-2 pr-5">
        <DialogTitle ref={heading} tabIndex={-1} className="leading-snug outline-none">{t('settings.general.activity.prompt')}</DialogTitle>
        <DialogDescription className="leading-relaxed">{t('settings.general.activity.purpose')}</DialogDescription>
      </DialogHeader>
      <DialogFooter className="mt-1 flex-row flex-wrap items-center justify-between gap-2 sm:justify-between">
        <ActivityDetails />
        <div className="ml-auto flex gap-2">
          <Button variant="outline" disabled={saving} onClick={() => void choose(false)}>{t('settings.general.activity.decline')}</Button>
          <Button disabled={saving} onClick={() => void choose(true)}>{t('settings.general.activity.accept')}</Button>
        </div>
      </DialogFooter>
    </DialogContent>
  </Dialog>
}
