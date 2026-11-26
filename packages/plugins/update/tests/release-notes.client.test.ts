/** 界面一半：按当前界面语言与是否内部用户挑更新说明（发布流水线写进 manifest 的 notesLocalized / notesLocalizedInternal）。 */
import { expect, test } from 'vitest'
import { pickReleaseNotes } from '../src/client/release-notes.ts'

test('前端按当前语言选择说明', () => {
  const rawJson = { notesLocalized: { 'zh-CN': '中文说明', 'en-US': 'English notes' } }
  expect(pickReleaseNotes(rawJson, 'fallback body', 'en-US')).toBe('English notes')
  expect(pickReleaseNotes(rawJson, 'fallback body', 'zh-CN')).toBe('中文说明')
})

test('目标语言缺失时回落到 zh-CN，再回落到 notes', () => {
  const zhOnly = { notesLocalized: { 'zh-CN': '中文说明' } }
  expect(pickReleaseNotes(zhOnly, 'manifest notes', 'en-US')).toBe('中文说明')

  const legacy = { notes: 'manifest notes' }
  expect(pickReleaseNotes(legacy, 'manifest notes', 'en-US')).toBe('manifest notes')
  expect(pickReleaseNotes(undefined, undefined, 'zh-CN')).toBe('')
})

test('notesLocalized 结构异常时不抛错', () => {
  expect(pickReleaseNotes({ notesLocalized: 'oops' }, 'body', 'zh-CN')).toBe('body')
  expect(pickReleaseNotes({ notesLocalized: { 'zh-CN': 42 } }, 'body', 'zh-CN')).toBe('body')
  expect(pickReleaseNotes({ notesLocalized: { 'zh-CN': '   ' } }, 'body', 'zh-CN')).toBe('body')
})

test('内部用户优先读 notesLocalizedInternal，缺失时回落到对外说明', () => {
  const rawJson = {
    notesLocalized: { 'zh-CN': '对外说明' },
    notesLocalizedInternal: { 'zh-CN': '对外说明\n内部说明' },
  }
  expect(pickReleaseNotes(rawJson, 'body', 'zh-CN', true)).toBe('对外说明\n内部说明')

  const withoutInternal = { notesLocalized: { 'zh-CN': '对外说明' } }
  expect(pickReleaseNotes(withoutInternal, 'body', 'zh-CN', true)).toBe('对外说明')
})

test('非内部用户只读对外说明', () => {
  const rawJson = {
    notesLocalized: { 'zh-CN': '对外说明' },
    notesLocalizedInternal: { 'zh-CN': '对外说明\n内部说明' },
  }
  expect(pickReleaseNotes(rawJson, 'body', 'zh-CN', false)).toBe('对外说明')
})
