/**
 * 托盘里电脑操控的一块按对话分组：每个对话一组，组里是它在用的应用。
 */
import type { ComputerUseInUse, ComputerUseUsedApp } from './host-remote.ts'

export interface TrayGroup {
  sessionId: string
  apps: ComputerUseUsedApp[]
  /** 没列出的应用个数。 */
  more: number
}

/** 一组最多列几个应用，多的只报个数。3 无依据。 */
const DEFAULT_LIMIT = 3

/** 宿主给的列表已按最近使用排好；每个会话取前 limit 个应用，more 是没列出的个数。 */
export function trayGroups(inUse: ComputerUseInUse[], limit = DEFAULT_LIMIT): TrayGroup[] {
  return inUse.map(entry => ({
    sessionId: entry.sessionId,
    apps: entry.apps.slice(0, limit),
    more: Math.max(entry.apps.length - limit, 0),
  }))
}
