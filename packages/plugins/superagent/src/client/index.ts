import type {} from '@ftai/plugin-superagent/remote'
/**
 * 主动助理的界面一半：页面（主对话、事项小窗与右侧面板）、设置页、导航入口，对话里打开事项的链接，以及侧栏会话行上的标记与事项会话的标题栏。数据都在宿主一半，经 remote 命名空间 `ftaiSuperagent` 取；功能停用后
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
import { preferences } from '@ftai/plugin-sdk/app'
import { PANEL_WIDTH_KEY } from './react/Panel.tsx'
import { applyChanges, createRuntime, projectHasTickets, RemoteFailure } from './react/runtime.ts'
import { createSettings, FEATURE_ID } from './react/Settings.tsx'
import { createPanelToggle, createTicketBlock, createView } from './react/View.tsx'
import { createChatHeader, createSessionMark } from './react/Sessions.tsx'
import { createTokenDialog } from './react/TokenDialog.tsx'
import type { SnapshotUpdate } from '../types.ts'

async function unwrap<T>(pending: Promise<RemoteResult<T>>): Promise<T> {
  const result = await pending
  if (result.ok) return result.value
  throw new RemoteFailure(result.error.code, result.error.details as Record<string, unknown> | undefined)
}

export const name = '@ftai/plugin-superagent'
export const inject = ['ftaiFeatures', 'remote']
export function apply(ctx: Context) {
  const messages = ctx.ftaiFeatures.createMessageScope({ 'zh-CN': zhCN, 'en-US': enUS })
  // 状态变了：托管的会话与侧栏标记跟着变
  const runtime = createRuntime(() => ctx.ftaiFeatures.invalidate())
  /** 移除项目的确认框里写过说明的项目。 */
  const toldProjects = new Set<string>()
  void preferences(FEATURE_ID).get(PANEL_WIDTH_KEY, null).then(width => { runtime.setPanelWidth(width) }).catch(() => {})
  const meta = () => (messages.locale() === 'zh-CN' ? zhMeta : enMeta).meta
  // 给谁用由远程开关决定（不可用时宿主停掉整行）；注册不等宿主一半，关着时入口、页面与设置照常
  ctx.ftaiFeatures.register({
    id: FEATURE_ID,
    name: () => meta().title,
    description: () => meta().description,
    view: {
      component: createView(runtime, messages),
      session: () => runtime.session(),
      // 主对话还没打开时用页面自己的右栏浏览器
      sidePanel: 'browser',
      // 同一入口再点一次关上打开着的事项；先 openView 再选中的调用方（聊天标题栏）不受影响
      onOpen: () => { runtime.reopen() },
      rail: { label: () => messages.t('page.title'), icon: IconRadar, activeIcon: IconRadarFilled, order: 40, modes: ['work'] },
      toolbar: { title: () => messages.t('page.title'), actions: createPanelToggle(runtime, messages) },
    },
    settings: { label: () => messages.t('settings.navLabel'), icon: IconRadar, group: 'integrations', order: 40, component: createSettings(runtime, messages) },
    markdownBlocks: [createTicketBlock(runtime, messages)],
    sessionMark: createSessionMark(runtime, messages),
    chatHeader: createChatHeader(runtime, messages),
    chatOverlay: createTokenDialog(runtime, messages),
    projectRemoval: {
      notice: path => {
        const told = projectHasTickets(runtime.getSnapshot().snapshot, path)
        if (told) toldProjects.add(path)
        else toldProjects.delete(path)
        return Promise.resolve(told ? messages.t('sessions.projectNotice') : null)
      },
      // 宿主自己也会定期核对，这里没告诉成也不会漏，只是按没提示过处理：没合并的分支留着
      removed: path => { runtime.getSnapshot().host?.projectsChanged(toldProjects.delete(path) ? path : null).catch(() => {}) },
    },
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
      sourceRemoval: id => unwrap(host.sourceRemoval(id)),
      leftoverBranches: () => unwrap(host.leftoverBranches()),
      clearBranches: ids => unwrap(host.clearBranches(ids)),
      projectsChanged: confirmed => unwrap(host.projectsChanged(confirmed)),
      confirmDeletion: ids => unwrap(host.confirmDeletion(ids)),
      viewing: id => unwrap(host.viewing(id)),
      saveInstructions: text => unwrap(host.saveInstructions(text)),
      editingInstructions: on => unwrap(host.editingInstructions(on)),
      approveSource: id => unwrap(host.approveSource(id)),
      answerToken: (id, token) => unwrap(host.answerToken(id, token)),
      setMode: mode => unwrap(host.setMode(mode)),
      setGitToken: (gitHost, token) => unwrap(host.setGitToken(gitHost, token)),
      clearGitToken: gitHost => unwrap(host.clearGitToken(gitHost)),
      ticketAction: (id, action) => unwrap(host.ticketAction(id, action)),
      ticketAnswer: (id, index) => unwrap(host.ticketAnswer(id, index)),
      openChat: () => unwrap(host.openChat()),
      chatAnswer: index => unwrap(host.chatAnswer(index)),
      lookback: go => unwrap(host.lookback(go)),
      feedChoices: (feed, key) => unwrap(host.feedChoices(feed, key)),
      watch(update, failed) {
        const stream = (scope.get('remote') as unknown as ClientRemote).$stream<SnapshotUpdate>({ name: 'superagent-state', open: signal => host.watch(signal), ended: () => new Error('superagent state stream ended') })
        const whole = applyChanges()
        let disposed = false
        void (async () => {
          for await (const frame of stream) {
            if (disposed) return
            update(whole(frame.value))
            if (!disposed) frame.accept()
          }
        })().catch(() => { if (!disposed) failed() })
        return () => { if (disposed) return; disposed = true; void stream.dispose().catch(() => {}) }
      },
    }), 'superagent: host remote')
  })
}
