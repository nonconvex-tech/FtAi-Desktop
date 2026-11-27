import { expect, vi } from 'vitest'
import type { BrowserToolOutcome } from '@/types/host/browser'
import type { BrowserToolName } from '@/services/browser-tool.service'
import { browserApplication } from './browser-application'
import { browserToolResult } from './browser-host-result'

const NONCE = '0123456789abcdef0123456789abcdef'

/**
 * 界面交回的结果按宿主的整理方式变成模型拿到的 JSON。成功（ok）与失败（error）都是一段 JSON；页面内容包在边界里，
 * 不用这个读。
 */
export function modelJson(outcome: unknown): Record<string, any> {
  const result = browserToolResult(outcome as BrowserToolOutcome, () => NONCE)
  const first = result.parts[0]
  expect(first?.type, '模型拿到的第一段应是文字').toBe('text')
  return JSON.parse((first as { text: string }).text)
}

/**
 * 模型拿到的结果里某个字段的值：逐段看，包在不可信边界里的先去掉边界再按 JSON 读；哪一段有这个字段就取哪一段的。
 * 用于 `browser_open` 这类结果（标签信息在边界里，我们自己加的字段可能在边界里也可能另起一段）。没有时为 undefined。
 */
export function modelField(outcome: unknown, key: string): unknown {
  const result = browserToolResult(outcome as BrowserToolOutcome, () => NONCE)
  for (const part of result.parts) {
    if (part.type !== 'text') continue
    const bounded = /^<external_[^>]+>\n([\s\S]*)\n<\/external_[^>]+>$/.exec(part.text)
    try {
      const value = JSON.parse(bounded ? bounded[1]! : part.text) as Record<string, unknown>
      if (value && typeof value === 'object' && key in value) return value[key]
    } catch {}
  }
  return undefined
}

/** 右栏偏好的替身：读出给定的快照，记下写入的内容。 */
export function panelPreferences(scopes: Record<string, unknown> = {}) {
  return {
    read: () => ({ scopes, openScopes: [], ratio: 0.35, contentSide: 'right' as const, skipSideChatConfirmation: false }),
    writeScopes: vi.fn(),
    writeOpenScopes: vi.fn(),
    writeRatio: vi.fn(),
    writeContentSide: vi.fn(),
    writeSkipSideChatConfirmation: vi.fn(),
  }
}

/**
 * 真实应用编排（右栏是真实的面板 store，浏览器调用经宿主推来的调用帧执行）上的几个常用动作：
 * 用户开标签、agent 显示 / 收起标签、打「留下」标记、推轮末（做完或停止）与重连，以及读右栏与浏览器状态。
 */
export async function agentTabsApp(cleanup: (() => Promise<void>)[], options: Parameters<typeof browserApplication>[0] = {}) {
  const f = await browserApplication(options)
  cleanup.push(f.dispose)
  const runtime = f.app.browserRuntime
  const tabs = () => runtime.store.getState().tabs
  const call = (tool: string, args: Record<string, unknown>, sessionId = 'a', turn = 1) => f.run(tool as BrowserToolName, args, sessionId, turn)
  return {
    ...f,
    tabs,
    /** 浏览器里最后加进来的那个标签（刚开的）。 */
    lastTab: () => [...tabs().values()].at(-1)!,
    /** 这个对话在标签条上的当前标签（浏览器状态）。 */
    active: (sessionId = 'a') => runtime.store.getState().active.get(sessionId),
    /** 主列当前对话的右栏。 */
    panel: () => f.shell.panels.current(),
    /** 用户自己在这个对话里开一个标签（右栏随之展开到它）。 */
    userTab(sessionId: string, url: string) {
      const tab = runtime.openUserTab(sessionId, url)
      expect(tab, '用户标签应能打开').toBeTruthy()
      return tab!
    },
    call,
    show: (tabId: string, visible: boolean, sessionId = 'a', turn = 1) => call('browser_show', { tabId, visible }, sessionId, turn),
    keep: (tabId: string, purpose: string, sessionId = 'a', turn = 1) => call('browser_keep', { tabId, purpose }, sessionId, turn),
    /** agent 列出这个对话的标签（只取内置的），按编号查。 */
    async listed(sessionId = 'a', turn = 1) {
      const outcome = await call('browser_tabs', {}, sessionId, turn) as { kind: string; tabs?: Array<Record<string, unknown>> }
      expect(outcome.kind).toBe('tabs')
      const builtin = (outcome.tabs ?? []).filter(tab => tab.browser === 'builtin')
      return (id: string) => builtin.find(tab => tab.id === id)
    },
    /** 宿主推来这个对话这一轮的轮末：用过浏览器的一轮正常做完。 */
    endTurn: (sessionId: string, turn: number) => f.events.turnEnd.emit(sessionId, turn, true),
    /** 宿主推来这个对话这一轮的轮末：这一轮没做完（用户按了停止，出错与宿主退出同样如此）。 */
    stopTurn: (sessionId: string, turn: number) => f.events.turnEnd.emit(sessionId, turn, false),
    /** 宿主重启或连接断开后重新连上（新一代 serve 流）。 */
    reconnect: () => f.events.reset.emit(),
  }
}
