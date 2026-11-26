/** 终端标签跨重启保存什么、怎样恢复，标题与引号规则怎样从路径得出。 */
import { expect, test } from 'vitest'
import { shellKindOf } from '../src/client/feature/shell-quote.ts'
import {
  clampTerminalTitle,
  directoryName,
  restoreTerminalTab,
  saveTerminalTab,
} from '../src/client/feature/tab.ts'

const tab = { sessionId: 'session-1', contentId: 'content-1', cwd: '/repo', title: 'zsh' }

test('终端标签保存所属会话、内容 id、目录与标题，会话句柄与退出态不跨重启', () => {
  expect(saveTerminalTab({ ...tab, handle: 'terminal-session:x', exited: true })).toEqual(tab)
})

test('恢复时丢弃没有所属会话或内容 id 的快照（含只存目录的旧标签），标题按上限截断', () => {
  expect(restoreTerminalTab(tab)).toEqual(tab)
  expect(restoreTerminalTab({ cwd: '/repo', title: 'zsh' })).toBeNull()
  expect(restoreTerminalTab({ ...tab, sessionId: '' })).toBeNull()
  expect(restoreTerminalTab({ ...tab, contentId: 42 })).toBeNull()
  expect(restoreTerminalTab({ ...tab, cwd: 7, title: 7 })).toEqual({ ...tab, cwd: '', title: '' })
  expect(restoreTerminalTab({ ...tab, title: 'x'.repeat(300) })?.title).toHaveLength(256)
  expect(restoreTerminalTab(tab, { sessionId: 'session-new' })).toEqual({
    ...tab,
    sessionId: 'session-new',
  })
  expect(clampTerminalTitle('y'.repeat(300))).toHaveLength(256)
})

test('按宿主报告的 shell 路径判断引号规则的家族', () => {
  expect(shellKindOf('/bin/zsh')).toBe('posix')
  expect(shellKindOf('/usr/local/bin/pwsh')).toBe('powershell')
  expect(shellKindOf('C:\\Program Files\\PowerShell\\7\\pwsh.exe')).toBe('powershell')
  expect(shellKindOf('C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\PowerShell.EXE')).toBe('powershell')
  expect(shellKindOf('C:\\Windows\\system32\\cmd.exe')).toBe('cmd')
})

test('标签标题回退到目录名：认反斜杠与末尾的分隔符', () => {
  expect(directoryName('/Users/me/repo')).toBe('repo')
  expect(directoryName('/Users/me/repo/')).toBe('repo')
  expect(directoryName('C:\\Users\\me\\repo')).toBe('repo')
  expect(directoryName('')).toBe('')
})
