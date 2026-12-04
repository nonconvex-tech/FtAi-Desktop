/**
 * 托盘按对话分组（`trayGroups`）：宿主给的列表已按最近使用排好，这里只截前几个应用、算出没列出的个数。
 *
 * 只比结构，不比文字。
 */
import { describe, expect, it } from 'vitest'
import type { ComputerUseInUse, ComputerUseUsedApp } from '../../src/client/host-remote.ts'
import { trayGroups } from '../../src/client/tray-groups.ts'

function app(bundleId: string): ComputerUseUsedApp {
  return { bundleId, appName: `名字 ${bundleId}` }
}

function session(sessionId: string, bundleIds: string[]): ComputerUseInUse {
  return { sessionId, apps: bundleIds.map(app) }
}

describe('trayGroups', () => {
  it('两个会话各 1～2 个应用：两组，会话与应用的顺序都不变，more 为 0', () => {
    const inUse = [session('s2', ['com.b', 'com.a']), session('s1', ['com.c'])]
    expect(trayGroups(inUse)).toEqual([
      { sessionId: 's2', apps: [app('com.b'), app('com.a')], more: 0 },
      { sessionId: 's1', apps: [app('com.c')], more: 0 },
    ])
  })

  it('limit 为 2、会话有 3 个应用：列前 2 个，more 为 1', () => {
    const inUse = [session('s1', ['com.a', 'com.b', 'com.c'])]
    expect(trayGroups(inUse, 2)).toEqual([
      { sessionId: 's1', apps: [app('com.a'), app('com.b')], more: 1 },
    ])
  })
})
