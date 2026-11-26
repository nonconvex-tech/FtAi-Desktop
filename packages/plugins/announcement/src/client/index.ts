import type { AnnouncementRemote } from './host-remote.ts'
/** 公告 React 入口：保留原 remote 和送达规则，状态只属于当前插件代际。 */
import type { Context } from 'cordis'
import type {} from '@ftai/plugin-sdk/remote'
import type {} from '@ftai/plugin-sdk/features'
import { createLogger } from '@ftai/plugin-sdk/app'
import { track } from '@ftai/plugin-sdk-internal/app'
import { parseAnnouncements } from './announcement.ts'
import { createAnnouncements } from './react/runtime.ts'
import { createViews } from './react/Views.tsx'
import zhCN from './i18n/zh-CN.ts'
import enUS from './i18n/en-US.ts'
import zhMeta from '../../locale/zh-CN.json'
import enMeta from '../../locale/en.json'

export const name = '@ftai/plugin-announcement'
export const inject = ['ftaiFeatures', 'remote']
export function apply(ctx: Context) {
  const messages = ctx.ftaiFeatures.createMessageScope({ 'zh-CN': { ...zhCN, feature: zhMeta.meta }, 'en-US': { ...enUS, feature: enMeta.meta } })
  const logger = createLogger('announcement')
  let current: Context | undefined
  const host = () => { if (!current) throw new Error('announcement_remote_unavailable'); return current.get('remote.ftaiAnnouncement') as unknown as AnnouncementRemote }
  const runtime = createAnnouncements({
    async active(signal) {
      const result = await host().active(signal)
      if (!result.ok) throw new Error(result.error.code)
      return parseAnnouncements(result.value)
    },
    async receipt(id, action) { const result = await host().receipt(id, action); if (!result.ok) throw new Error(result.error.code) },
  }, logger.warn, (event, properties) => track('announcement', event, properties))
  const { Banner, Modal } = createViews(runtime, messages, logger)
  ctx.ftaiFeatures.register({ id: 'announcement', name: () => messages.t('feature.title'), description: () => messages.t('feature.description'), alwaysOn: true, banner: Banner, overlay: Modal, setup: runtime.start })
  ctx.effect(() => () => runtime.dispose(), 'announcement: React state')

  ctx.inject(['remote.ftaiAnnouncement'], scope => {
    current = scope; runtime.connected()
    scope.effect(() => () => { if (current === scope) { current = undefined; runtime.disconnected() } }, 'announcement: remote calls')
  })
}
