import { createElement } from 'react'
import { expect, it } from 'vitest'
import { createMessages } from '@/i18n/react'

it('提示按双语消息语序保留 React 操作节点，无 HTML 拼装或字符串化丢失', () => {
  const messages = createMessages('zh-CN')
  const first = createElement('button', { type: 'button' }, 'Open'), second = createElement('button', { type: 'button' }, 'Settings')
  for (const locale of ['zh-CN', 'en-US'] as const) {
    messages.apply(locale)
    const parts = messages.renderParts('settings.archivedProjects.restoreToast.message', { action1: first })
    // 真实已存在的消息用于验证节点插值；两动作模板另行核对各节点身份。
    expect(parts).toContain(first)
    const pair = messages.renderParts('sidebar.archiveToast.message', { action1: first, action2: second })
    expect(pair.filter(part => part === first || part === second)).toEqual([first, second])
  }
  messages.dispose()
})
