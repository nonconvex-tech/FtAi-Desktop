import type {} from '@ftai/plugin-feedback/remote'
/** React 界面只组织本地表单；上传、打包和提交继续由原宿主 remote 执行。 */
import type { Context } from 'cordis'
import type {} from '@ftai/plugin-sdk/remote'
import type {} from '@ftai/plugin-sdk/features'
import { createLogger } from '@ftai/plugin-sdk/app'
import { flushLogs, track } from '@ftai/plugin-sdk-internal/app'
import { IconMessageReport } from '@tabler/icons-react'
import { createFeedback, FeedbackRemoteError } from './react/runtime.ts'
import { createDialog } from './react/Dialog.tsx'
import zhCN from './i18n/zh-CN.ts'
import enUS from './i18n/en-US.ts'
import zhMeta from '../../locale/zh-CN.json'
import enMeta from '../../locale/en.json'
import type { RemoteResult } from '@ftai/plugin-sdk/remote'

export const name = '@ftai/plugin-feedback'
export const inject = ['ftaiFeatures', 'remote']
export function apply(ctx: Context) {
  const messages = ctx.ftaiFeatures.createMessageScope({ 'zh-CN': { ...zhCN, feature: zhMeta.meta }, 'en-US': { ...enUS, feature: enMeta.meta } })
  const logger = createLogger('feedback')
  let current: Context | undefined
  const host = () => { if (!current) throw new Error('feedback_remote_unavailable'); return current.remote.ftaiFeedback }
  async function unwrap<T>(pending: Promise<RemoteResult<T>>) {
    const result = await pending
    if (!result.ok) throw new FeedbackRemoteError(result.error.code, result.error.details)
    return result.value
  }
  const runtime = createFeedback({
    previewSession: (sessionId, signal) => unwrap(host().previewSession(sessionId, signal)),
    async uploadImage(file, type, signal) {
      const owner = current
      const dataBase64 = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader()
        const abort = () => { reader.abort(); reject(new Error('feedback_detached')) }
        reader.onload = () => { const value = String(reader.result); resolve(value.slice(value.indexOf(',') + 1)) }
        reader.onerror = () => reject(reader.error)
        reader.onloadend = () => signal.removeEventListener('abort', abort)
        if (signal.aborted) { reject(new Error('feedback_detached')); return }
        signal.addEventListener('abort', abort, { once: true }); reader.readAsDataURL(file)
      })
      // 读取文件期间换账号、卸载或宿主重连，不把旧图片发给新的命名空间。
      if (signal.aborted || !owner || current !== owner) throw new Error('feedback_detached')
      return unwrap(owner.remote.ftaiFeedback.uploadImage({ name: file.name, type, dataBase64 }))
    },
    submit: request => unwrap(host().submit(request)),
    flushLogs: flushLogs,
    opened: () => track('feedback', 'open'),
    submitted: summary => track('feedback', 'submit', { include_session: summary.includeSession, image_count: summary.imageCount, contact_email: summary.contactEmail }),
  }, () => ctx.ftaiFeatures.invalidate(), logger.warn)
  const Dialog = createDialog(runtime, messages)
  // 内置功能：常开，「功能与插件」页不列（宿主清单同样标为 always_on）
  ctx.ftaiFeatures.register({ id: 'feedback', name: () => messages.t('feature.title'), description: () => messages.t('feature.description'), alwaysOn: true, overlay: Dialog,
    commands: [{ id: 'send', label: () => messages.t('menu'), run: () => runtime.setOpen(true), appMenu: 'help', accountMenu: { icon: IconMessageReport }, available: runtime.available }],
  })
  ctx.effect(() => () => runtime.dispose(), 'feedback: React state')

  ctx.inject(['remote.ftaiFeedback'], scope => {
    current = scope; runtime.connected()
    scope.effect(() => () => { if (current === scope) { current = undefined; runtime.disconnected() } }, 'feedback: remote calls')
  })
}
