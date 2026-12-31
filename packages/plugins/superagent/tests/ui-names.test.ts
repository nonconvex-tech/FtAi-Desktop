import { expect, it } from 'vitest'
import enUS from '../src/client/i18n/en-US.ts'
import zhCN from '../src/client/i18n/zh-CN.ts'
import { UI_NAMES } from '../src/prompts.ts'

it('助理提到的模式、按钮与标签和界面同名', () => {
  const names = (messages: typeof zhCN) => ({ assistant: messages.page.title, ...messages.settings.modes, accept: messages.ticket.accept, activity: messages.panel.activity, custom: messages.panel.custom, instructions: messages.panel.instructions })
  expect(UI_NAMES).toEqual({ 'zh-CN': names(zhCN), 'en-US': names(enUS) })
})
