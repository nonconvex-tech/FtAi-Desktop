import { useEffect, useLayoutEffect, useRef, useSyncExternalStore } from 'react'
import { IconAlertCircle, IconAlertTriangle, IconExternalLink, IconInfoCircle, IconX } from '@tabler/icons-react'
import {
  type AppLogger,
  Button,
  IconButton,
  Dialog,
  DialogBody,
  DialogContent,
  DialogFooter,
  MarkdownView,
  useMessages,
  openExternal,
} from '@ftai/plugin-sdk/app'
import { useAccount } from '@ftai/plugin-sdk-internal/app'
import type { MessageScope } from '@ftai/plugin-sdk/features'
import type { Announcements } from './runtime.ts'

const icons = { info: IconInfoCircle, warning: IconAlertTriangle, critical: IconAlertCircle }
const colors = { info: 'text-info', warning: 'text-warning', critical: 'text-destructive' }
const backgrounds = { info: 'bg-info/10', warning: 'bg-warning/10', critical: 'bg-destructive/10' }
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
      const Icon = icons[item.severity]
      return <div role="status" aria-label={t('bannerLabel')} className={`flex shrink-0 items-center gap-3 border-b border-border/60 px-4 py-2 text-sm ${backgrounds[item.severity]}`}>
        <Icon className={`size-4 shrink-0 ${colors[item.severity]}`} />
        <div className="flex min-w-0 flex-1 flex-wrap items-baseline gap-x-2 gap-y-0.5"><span className="shrink-0 font-medium text-foreground">{item.title}</span><MarkdownView source={item.content} allowRemoteImages className="min-w-0 text-muted-foreground [&>.markdown-html>p]:m-0 [&>.markdown-html>p]:inline" /></div>
        {item.ctaUrl && item.ctaLabel && <Button size="md" variant="outline" className="shrink-0" onClick={() => { runtime.ctaClicked(item); void openExternal(item.ctaUrl!).catch(error => logger.warn('failed to open the announcement link', error)) }}>{item.ctaLabel}</Button>}
        {item.dismissible && <IconButton size="xs" variant="ghost" className="shrink-0" label={t('dismiss')} onClick={() => runtime.dismiss(item.id)} icon={<IconX />} />}
      </div>
    },
    Modal() {
      const { t } = useMessages(messages), item = useAnnouncement('modal')
      const returnFocus = useRef<HTMLElement | null>(null)
      const Icon = icons[item?.severity ?? 'info']
      const close = () => { if (item) runtime.dismiss(item.id) }
      // 说明只给读屏，界面上不显示
      return <Dialog open={item !== null} onOpenChange={open => { if (!open) close() }}>
        <DialogContent
          title={item && <span className="flex items-center gap-3"><span className="flex size-9 shrink-0 items-center justify-center rounded-full bg-muted/70"><Icon className={`size-5 ${colors[item.severity]}`} /></span><span className="min-w-0">{item.title}</span></span>}
          description={<span className="sr-only">{t('modalDescription')}</span>}
          onOpenAutoFocus={() => { returnFocus.current = document.activeElement instanceof HTMLElement ? document.activeElement : null }}
          onCloseAutoFocus={event => { if (returnFocus.current?.isConnected) { event.preventDefault(); returnFocus.current.focus() } }}
        >
          {item && <><DialogBody className="max-h-72"><MarkdownView source={item.content} allowRemoteImages /></DialogBody>
          <DialogFooter><Button variant={item.ctaUrl && item.ctaLabel ? 'ghost' : 'primary'} onClick={close}>{t('gotIt')}</Button>{item.ctaUrl && item.ctaLabel && <Button variant="primary" onClick={() => {
            // 外链晚返回时只关闭原公告；账号/公告变化后不能误关新的弹窗。
            const before = runtime.getSnapshot()
            runtime.ctaClicked(item)
            void openExternal(item.ctaUrl!).then(() => { if (runtime.getSnapshot() === before) close() }).catch(error => logger.warn('failed to open the announcement link', error))
          }}><IconExternalLink className="size-4" />{item.ctaLabel}</Button>}</DialogFooter></>}
        </DialogContent>
      </Dialog>
    },
  }
}
