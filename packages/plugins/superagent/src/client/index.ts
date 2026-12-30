import type {} from '@ftai/plugin-superagent/remote'
/**
 * 主动助理的界面一半：页面（左列工单列表、右列工单详情）、设置页、导航入口，以及侧栏会话行上的标记与工单会话的标题栏。数据都在宿主一半，经 remote 命名空间 `ftaiSuperagent` 取；功能停用后
 * 两半都不加载，入口、页面与设置页一起消失。
 */
import type { Context } from 'cordis'
import type {} from '@ftai/plugin-sdk/remote'
import type {} from '@ftai/plugin-sdk/features'
import type { ClientRemote, RemoteResult } from '@ftai/plugin-sdk/remote'
import { IconRadar, IconRadarFilled } from '@tabler/icons-react'
import zhCN from './i18n/zh-CN.ts'
import enUS from './i18n/en-US.ts'
import zhMeta from '../../locale/zh-CN.json'
import enMeta from '../../locale/en.json'
import { createRuntime, RemoteFailure } from './react/runtime.ts'
import { createSettings, FEATURE_ID } from './react/Settings.tsx'
import { createNotifier, createView } from './react/View.tsx'
import { createChatHeader, createSessionMark } from './react/Sessions.tsx'
import { createTokenDialog } from './react/TokenDialog.tsx'
import type { Snapshot } from '../types.ts'

async function unwrap<T>(pending: Promise<RemoteResult<T>>): Promise<T> {
  const result = await pending
  if (result.ok) return result.value
  throw new RemoteFailure(result.error.code, result.error.details as Record<string, unknown> | undefined)
}

export const name = '@ftai/plugin-superagent'
export const inject = ['ftaiFeatures', 'remote']
export function apply(ctx: Context) {
  const messages = ctx.ftaiFeatures.createMessageScope({ 'zh-CN': zhCN, 'en-US': enUS })
  // 状态变了：角标跟着变
  const runtime = createRuntime(() => ctx.ftaiFeatures.invalidate())
  const meta = () => (messages.locale() === 'zh-CN' ? zhMeta : enMeta).meta
  // 给谁用由远程开关决定（不可用时宿主停掉整行）；注册不等宿主一半，关着时入口、页面与设置照常
  ctx.ftaiFeatures.register({
    id: FEATURE_ID,
    name: () => meta().title,
    description: () => meta().description,
    // 主面板分两列：左列工单列表，右列托管选中工单的会话（选中或清单变了时运行时 invalidate）；应用左栏照常是导航与会话
    view: {
      component: createView(runtime, messages),
      session: () => runtime.session(),
      // 选中的工单还没有会话（建议）时用页面自己的右栏浏览器：卡片上的原消息、MR 链接在应用里打开，几张建议共用
      sidePanel: 'browser',
      // 同一入口再点一次回到默认页；先 openView 再选中的调用方（聊天标题栏）不受影响
      onOpen: () => { runtime.reopen() },
      rail: { label: () => messages.t('page.title'), icon: IconRadar, activeIcon: IconRadarFilled, order: 40, modes: ['work'] },
      toolbar: { title: () => messages.t('page.title') },
    },
    settings: { label: () => messages.t('settings.navLabel'), icon: IconRadar, group: 'integrations', order: 40, component: createSettings(runtime, messages) },
    overlay: createNotifier(runtime, messages),
    sessionMark: createSessionMark(runtime, messages),
    chatHeader: createChatHeader(runtime, messages),
    chatOverlay: createTokenDialog(runtime, messages),
  })
  ctx.effect(() => () => { runtime.dispose() }, 'superagent: React state')

  ctx.inject(['remote.ftaiSuperagent'], scope => {
    const host = scope.remote.ftaiSuperagent
    // 宿主拿不到界面语言：连上时与用户切换语言时告诉它，评估按它写标题与打算
    const tellLocale = () => { void host.setLocale(messages.locale()).catch(() => {}) }
    tellLocale()
    scope.effect(() => messages.subscribe(tellLocale), 'superagent: locale')
    // 用户在用应用时才回头看等着他的工单：窗口获得焦点时告诉宿主，隔多久看一次由宿主把关
    const revisit = () => { void host.revisit().catch(() => {}) }
    if (document.hasFocus()) revisit()
    scope.effect(() => {
      window.addEventListener('focus', revisit)
      return () => window.removeEventListener('focus', revisit)
    }, 'superagent: revisit on focus')
    scope.effect(() => runtime.bindHost({
      settingsView: () => unwrap(host.settingsView()),
      defaultModels: () => unwrap(host.defaultModels()),
      saveSettings: settings => unwrap(host.saveSettings(settings)),
      removeSource: id => unwrap(host.removeSource(id)),
      approveSource: id => unwrap(host.approveSource(id)),
      answerToken: (id, token) => unwrap(host.answerToken(id, token)),
      setMode: mode => unwrap(host.setMode(mode)),
      setGitToken: (gitHost, token) => unwrap(host.setGitToken(gitHost, token)),
      clearGitToken: gitHost => unwrap(host.clearGitToken(gitHost)),
      ticketAction: (id, action) => unwrap(host.ticketAction(id, action)),
      ticketAnswer: (id, index) => unwrap(host.ticketAnswer(id, index)),
      lookback: go => unwrap(host.lookback(go)),
      feedChoices: (feed, key) => unwrap(host.feedChoices(feed, key)),
      watch(update, failed) {
        const stream = (scope.get('remote') as unknown as ClientRemote).$stream<Snapshot>({ name: 'superagent-state', open: signal => host.watch(signal), ended: () => new Error('superagent state stream ended') })
        let disposed = false
        void (async () => {
          for await (const frame of stream) {
            if (disposed) return
            update(frame.value)
            if (!disposed) frame.accept()
          }
        })().catch(() => { if (!disposed) failed() })
        return () => { if (disposed) return; disposed = true; void stream.dispose().catch(() => {}) }
      },
    }), 'superagent: host remote')
  })
}
