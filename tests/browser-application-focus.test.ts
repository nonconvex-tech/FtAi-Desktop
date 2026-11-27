// @vitest-environment jsdom
import { afterEach, expect, it } from 'vitest'
import { browserApplication } from './helpers/browser-application'
const cleanup: (() => Promise<void>)[] = []
afterEach(async () => { for (const dispose of cleanup.splice(0)) await dispose(); document.body.replaceChildren() })
async function fixture() { const f = await browserApplication(); cleanup.push(f.dispose); return f }
// agent 开页不展开右栏、不抢焦点，也不切当前标签（照 Codex），画面改在画中画里看；对话里原本没有标签时，第一个成为当前标签。
it('当前会话连续两次 Agent 开页，每次都是新标签；第一个成为右栏当前标签，第二个不切过去，都不展开右栏；已有标签动作不切换', async () => {
  const f = await fixture(), first = await f.open(), revision = f.shell.panels.store.getState().focusRevision, next = await f.open()
  expect(first.tab.id).not.toBe(next.tab.id)
  expect(f.shell.panels.current().sideActive).toBe(first.tab.id); expect(f.shell.panels.current().open).toBe(false)
  expect(f.shell.panels.store.getState().focusRevision).toBe(revision)
  const active = f.shell.panels.current().sideActive, before = f.shell.panels.store.getState().focusRevision
  await f.run('browser_click', { tabId: first.tab.id, ref: 'e1' })
  expect(f.shell.panels.current().sideActive).toBe(active); expect(f.shell.panels.store.getState().focusRevision).toBe(before)
})
it('后台会话开页不切前台、不展开前台右栏，切回可找到每次新开的标签，当前标签是第一个', async () => {
  const f = await fixture(); expect(f.shell.panels.current().open).toBe(false)
  const first = await f.open('b'), next = await f.open('b')
  expect(first.tab.id).not.toBe(next.tab.id); expect(f.app.workspace.store.getState().currentSessionId).toBe('a')
  expect(f.shell.panels.current().side).toHaveLength(0); expect(f.shell.panels.current().open).toBe(false)
  f.app.workspace.selectSession('b')
  expect(f.shell.panels.current().side.map(tab => tab.id)).toEqual([first.tab.id, next.tab.id]); expect(f.shell.panels.current().sideActive).toBe(first.tab.id)
  expect(f.shell.panels.current().open).toBe(false)
})
it.each([true, false])('完整视图主视图显示=%s 时，Agent 新页不切当前标签，也不把用户切走', async main => {
  const f = await fixture(), first = await f.open(); f.shell.panels.toggleFullView(); if (main) f.shell.panels.showMainView()
  const before = f.shell.panels.store.getState().mainViewActive, next = await f.open()
  expect(f.shell.panels.store.getState().fullView).toBe(true); expect(f.shell.panels.store.getState().mainViewActive).toBe(before)
  expect(f.shell.panels.current().sideActive).toBe(first.tab.id); expect(next.tab.id).not.toBe(first.tab.id)
})
it('分屏下右栏已由用户展开时，Agent 开页保持展开，仍显示原来的标签', async () => {
  const f = await fixture(), first = await f.open()
  expect(f.shell.panels.current().open).toBe(false)
  f.shell.panels.activate(first.tab.id); expect(f.shell.panels.current().open).toBe(true)
  const opened = await f.open()
  expect(f.shell.panels.store.getState().fullView).toBe(false); expect(f.shell.panels.current().open).toBe(true); expect(f.shell.panels.current().sideActive).toBe(first.tab.id); expect(opened.tab.id).not.toBe(first.tab.id)
})
it('侧栏已由用户展开时 Agent 开新页：侧栏仍显示原来的标签，焦点不离开用户当前所在的位置（focusRevision 不变）', async () => {
  const f = await fixture(), first = await f.open()
  f.shell.panels.activate(first.tab.id); expect(f.shell.panels.current().open).toBe(true)
  const revision = f.shell.panels.store.getState().focusRevision, surface = f.shell.panels.store.getState().focusedSurface
  const next = await f.open()
  expect(f.shell.panels.current().open).toBe(true); expect(f.shell.panels.current().sideActive).toBe(first.tab.id); expect(next.tab.id).not.toBe(first.tab.id)
  expect(f.shell.panels.store.getState().focusRevision).toBe(revision)
  expect(f.shell.panels.store.getState().focusedSurface).toBe(surface)
})
