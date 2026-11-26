import { afterAll, afterEach, expect, it, vi } from 'vitest'
import { createHash } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import reference from './fixtures/i18n-vue-reference.json'
import { createMessages, type MessageResources } from '@/i18n/react'
import zhCN from '@/i18n/messages/zh-CN'
import enUS from '@/i18n/messages/en-US'

afterEach(() => { vi.unstubAllGlobals() })

const featureZh = import.meta.glob<MessageResources['zh-CN']>('../packages/plugins/*/src/client/i18n/zh-CN.ts', { eager: true, import: 'default' })
const featureEn = import.meta.glob<MessageResources['en-US']>('../packages/plugins/*/src/client/i18n/en-US.ts', { eager: true, import: 'default' })
const resources = [
  { name: 'core', messages: { 'zh-CN': zhCN, 'en-US': enUS } },
  ...Object.entries(featureZh).map(([path, zh]) => ({ name: path.split('/')[3], messages: { 'zh-CN': zh, 'en-US': featureEn[path.replace('zh-CN.ts', 'en-US.ts')] } })),
]
// 新增、修改或删除文案后，先核对文案 diff 只含预期改动，再以 UPDATE_I18N_REFERENCE=1 重算基线；
// 未改动的键结果不变，重算只把预期改动收进快照。
const updating = !!process.env.UPDATE_I18N_REFERENCE
const updated: Record<string, unknown> = { ...reference }
afterAll(() => {
  if (updating) writeFileSync(new URL('./fixtures/i18n-vue-reference.json', import.meta.url), JSON.stringify(updated, null, 2) + '\n')
})
function leaves(value: Record<string, unknown>, prefix = ''): [string, string][] {
  return Object.entries(value).flatMap(([key, child]) => typeof child === 'string' ? [[prefix + key, child]] as [string, string][] : leaves(child as Record<string, unknown>, prefix + key + '.'))
}

it.each(resources)('$name 的实际 Intlify 插值与复数保持退役前逐条对照结果', ({ name, messages }) => {
  const runtime = createMessages('zh-CN')
  const scope = runtime.scope(messages)
  expect(leaves(messages['zh-CN']).map(([key]) => key).sort()).toEqual(leaves(messages['en-US']).map(([key]) => key).sort())
  for (const locale of ['zh-CN', 'en-US'] as const) {
    runtime.apply(locale)
    // 基线是迁移前的 i18n 引擎逐条翻译后冻结的结果；守住每个键及五档复数结果与之一致。
    const results: [string, string[]][] = []
    for (const [key, text] of leaves(messages[locale]).filter(([key]) => name !== 'core' || key !== 'chat.sendFile.fileSize')) {
      const translations: string[] = []
      for (const plural of [0, 1, 2, 3, 11]) {
        const named = Object.fromEntries([...text.matchAll(/\{(\w+)\}/g)].map(([, name]) => [name, ['count', 'n', 'days', 'num', 'total', 'index'].includes(name) ? plural : 'sample']))
        translations.push(scope.t(key, named, plural))
      }
      results.push([key, translations])
    }
    const actual = { keys: results.length, hash: createHash('sha256').update(JSON.stringify(results)).digest('hex') }
    if (updating) updated[`${name}:${locale}`] = actual
    else expect(actual).toEqual(reference[`${name}:${locale}` as keyof typeof reference])
    if (name === 'core') expect(scope.t('chat.sendFile.fileSize', {size: scope.n(2), unit: 'KB'})).toBe('2 KB')
    expect(scope.n(1234.56, { maximumFractionDigits: 1 })).toBe(new Intl.NumberFormat(locale, { maximumFractionDigits: 1 }).format(1234.56))
    expect(scope.d(Date.UTC(2026, 9, 24), { timeZone: 'UTC', year: 'numeric', month: 'long' })).toBe(new Intl.DateTimeFormat(locale, { timeZone: 'UTC', year: 'numeric', month: 'long' }).format(Date.UTC(2026, 9, 24)))
  }
  runtime.dispose()
})

it('快照稳定、跟随系统，作用域互相隔离且不从核心或其他应用回退', () => {
  vi.stubGlobal('navigator', { languages: ['en-US'], language: 'en-US' })
  const app = createMessages()
  const other = createMessages('zh-CN')
  const first = app.scope({ 'zh-CN': { name: '甲' }, 'en-US': { name: 'A' } })
  const second = app.scope({ 'zh-CN': { name: '乙' }, 'en-US': { name: 'B' } })
  const listener = vi.fn()
  const stop = first.subscribe(listener)
  const before = app.getSnapshot()
  app.apply('system')
  expect(app.getSnapshot()).toBe(before)
  expect(listener).not.toHaveBeenCalled()
  expect(first.t('name')).toBe('A')
  expect(second.t('name')).toBe('B')
  expect(first.t('common.cancel')).toBe('common.cancel')
  expect(app.t('common.cancel')).toBe('Cancel')
  vi.stubGlobal('navigator', { languages: ['zh-TW'], language: 'zh-TW' })
  app.apply('system')
  expect(first.t('name')).toBe('甲')
  expect(other.locale()).toBe('zh-CN')
  expect(listener).toHaveBeenCalledTimes(1)
  stop()
  app.dispose()
  const disposed = app.getSnapshot()
  app.apply('en-US')
  expect(app.getSnapshot()).toBe(disposed)
  other.dispose()
})
