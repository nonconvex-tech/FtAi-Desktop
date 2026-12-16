import { useEffect, useLayoutEffect, useRef, useSyncExternalStore } from 'react'
import { IconAlertCircle, IconAlertTriangle, IconExternalLink, IconInfoCircle, IconX } from '@tabler/icons-react'
import {
  type AppLogger,
  Button,
  Dialog,
  DialogContent,
  DialogHeader,
  DialogFooter,
  DialogTitle,
  DialogDescription,
  MarkdownView,
  useMessages,
  openExternal,
} from '@ftai/plugin-sdk/app'
import { useAccount } from '@ftai/plugin-sdk-internal/app'
import type { MessageScope } from '@ftai/plugin-sdk/features'
import type { Announcement } from '../announcement.ts'
import type { Announcements } from './runtime.ts'

const SEVERITY = {
  info: { Icon: IconInfoCircle, color: 'text-info', background: 'bg-info/10' },
  warning: { Icon: IconAlertTriangle, color: 'text-warning', background: 'bg-warning/10' },
  critical: { Icon: IconAlertCircle, color: 'text-destructive', background: 'bg-destructive/10' },
} satisfies Record<Announcement['severity'], { Icon: typeof IconInfoCircle; color: string; background: string }>

/** 按钮标签与链接只能成对使用，缺一就不显示按钮。 */
function callToAction(item: Announcement) {
  return item.ctaUrl && item.ctaLabel ? { url: item.ctaUrl, label: item.ctaLabel } : null
}

export function createViews(runtime: Announcements, messages: MessageScope, logger: AppLogger) {
  function useAnnouncement(type: 'banner' | 'modal') {
    const account = useAccount()
    const subject = account.user ? JSON.stringify([account.user.id, account.user.activeCompanyId, account.internal]) : null
    const snapshot = useSyncExternalStore(runtime.subscribe, runtime.getSnapshot)
    useLayoutEffect(() => {
      if (type !== 'modal') return
      runtime.setSubject(subject)
      return () => runtime.setSubject(null)
    }, [subject])
    const item = subject === snapshot.subject ? runtime.visible(type) : null
    useEffect(() => { if (item) runtime.impression(item.id) }, [item?.id])
    return item
  }
  return {
    Banner() {
      const { t } = useMessages(messages), item = useAnnouncement('banner')
      if (!item) return null
      const { Icon, color, background } = SEVERITY[item.severity]
      const cta = callToAction(item)
      return <div role="status" aria-label={t('bannerLabel')} className={`flex shrink-0 items-center gap-3 border-b border-border/60 px-4 py-2 text-sm ${background}`}>
        <Icon className={`size-4 shrink-0 ${color}`} />
        <div className="flex min-w-0 flex-1 flex-wrap items-baseline gap-x-2 gap-y-0.5"><span className="shrink-0 font-medium text-foreground">{item.title}</span><MarkdownView source={item.content} allowRemoteImages className="min-w-0 text-muted-foreground [&>.markdown-html>p]:m-0 [&>.markdown-html>p]:inline" /></div>
        {cta && <Button size="xs" variant="outline" className="shrink-0" onClick={() => { runtime.ctaClicked(item); void openExternal(cta.url).catch(error => logger.warn('failed to open the announcement link', error)) }}>{cta.label}</Button>}
        {item.dismissible && <Button size="icon-xs" variant="ghost" className="shrink-0" aria-label={t('dismiss')} onClick={() => runtime.dismiss(item.id)}><IconX /></Button>}
      </div>
    },
    Modal() {
      const { t } = useMessages(messages), item = useAnnouncement('modal')
      const returnFocus = useRef<HTMLElement | null>(null)
      const { Icon, color } = SEVERITY[item?.severity ?? 'info']
      const cta = item && callToAction(item)
      const close = () => { if (item) runtime.dismiss(item.id) }
      return <Dialog open={item !== null} onOpenChange={open => { if (!open) close() }}><DialogContent onOpenAutoFocus={() => { returnFocus.current = document.activeElement instanceof HTMLElement ? document.activeElement : null }} onCloseAutoFocus={event => { if (returnFocus.current?.isConnected) { event.preventDefault(); returnFocus.current.focus() } }}>
        {item && <><DialogHeader><div className="flex items-start gap-3 pr-7"><div className="mt-0.5 flex size-9 shrink-0 items-center justify-center rounded-full bg-muted/70"><Icon className={`size-5 ${color}`} /></div><div className="min-w-0 text-left"><DialogTitle>{item.title}</DialogTitle><DialogDescription className="sr-only">{t('modalDescription')}</DialogDescription></div></div></DialogHeader>
          <div className="max-h-72 overflow-y-auto text-sm leading-5 text-muted-foreground"><MarkdownView source={item.content} allowRemoteImages /></div>
          <DialogFooter><Button variant={cta ? 'ghost' : 'default'} onClick={close}>{t('gotIt')}</Button>{cta && <Button onClick={() => {
            // 外链晚返回时只关闭原公告；账号/公告变化后不能误关新的弹窗。
            const before = runtime.getSnapshot()
            runtime.ctaClicked(item)
            void openExternal(cta.url).then(() => { if (runtime.getSnapshot() === before) close() }).catch(error => logger.warn('failed to open the announcement link', error))
          }}><IconExternalLink />{cta.label}</Button>}</DialogFooter></>}
      </DialogContent></Dialog>
    },
  }
}
