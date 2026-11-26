import { afterEach, expect, it } from 'vitest'
import { applyLocale, bindServiceMessages, getEffectiveLocale, translate } from '@/i18n'
import { createMessages } from '@/i18n/core'

afterEach(() => { applyLocale('system') })

it('服务读取实际应用的语言和插值，切换无需复制消息或重建服务', () => {
  const messages = createMessages('zh-CN')
  const release = bindServiceMessages(messages)
  try {
    expect(getEffectiveLocale()).toBe('zh-CN')
    expect(translate('common.cancel')).toBe('取消')
    messages.apply('en-US')
    expect(getEffectiveLocale()).toBe('en-US')
    expect(translate('common.cancel')).toBe('Cancel')
    expect(translate('tray.untitledSession')).toBe(messages.t('tray.untitledSession'))
  } finally { release(); messages.dispose() }
})

it('旧代迟到清理不撤销新代；最后一代卸载后不再读它的状态', () => {
  applyLocale('zh-CN')
  const old = createMessages('en-US'), next = createMessages('en-US')
  const releaseOld = bindServiceMessages(old), releaseNext = bindServiceMessages(next)
  releaseOld(); old.dispose()
  expect(translate('common.cancel')).toBe('Cancel')
  next.apply('zh-CN')
  expect(translate('common.cancel')).toBe('取消')
  releaseNext(); next.dispose()
  next.apply('en-US')
  expect(getEffectiveLocale()).toBe('zh-CN')
  releaseOld(); releaseNext()
})

it('同一消息实例重新绑定后，旧登记的清理也不能撤销新登记', () => {
  applyLocale('zh-CN')
  const messages = createMessages('en-US')
  const releaseOld = bindServiceMessages(messages), releaseNext = bindServiceMessages(messages)
  releaseOld()
  expect(translate('common.cancel')).toBe('Cancel')
  releaseNext(); messages.dispose()
  expect(translate('common.cancel')).toBe('取消')
})
