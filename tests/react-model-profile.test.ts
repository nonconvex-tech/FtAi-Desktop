// @vitest-environment jsdom
import { act, createElement, type ReactElement } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import { ModelProfileCard, ModelProfileDetails, ModelTags } from '@/components/react/chat/ModelProfile'
import { TooltipProvider } from '@/components/react/ui/Tooltip'
import { CoreMessagesProvider } from '@/composables/react/useCoreMessages'
import { createMessages } from '@/i18n/react'
import enUS from '@/i18n/messages/en-US'
import zhCN from '@/i18n/messages/zh-CN'
import type { ProviderModel } from '@/types/provider'

const disposers: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const dispose of disposers.splice(0)) await dispose()
  vi.unstubAllGlobals()
})

const plain: ProviderModel = { id: 'plain', name: 'Plain', reasoningEfforts: [] }
const full: ProviderModel = {
  ...plain,
  id: 'full',
  name: 'Full',
  profile: {
    tags: ['recommended', 'expensive'],
    description: { 'zh-CN': '价格昂贵，只用于复杂工作', 'en-US': 'Costly, for the hardest work' },
    multimodal: false,
    contextWindow: 1_048_576,
  },
}

async function mount(locale: 'zh-CN' | 'en-US', view: ReactElement) {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const app = createMessages(locale)
  const messages = app.scope({ 'zh-CN': zhCN, 'en-US': enUS })
  const element = document.createElement('div')
  document.body.append(element)
  const root = createRoot(element)
  await act(async () => root.render(createElement(CoreMessagesProvider, { messages }, createElement(TooltipProvider, null, view))))
  disposers.push(async () => {
    await act(async () => root.unmount())
    app.dispose()
    element.remove()
  })
  return { element, app }
}

it('标识按当前语言显示，切换语言不用重新拉取资料', async () => {
  const { element, app } = await mount('zh-CN', createElement(ModelProfileDetails, { model: full }))
  expect(element.textContent).toContain('价格昂贵，只用于复杂工作')
  expect(element.textContent).toContain('不支持图片')
  await act(async () => { app.apply('en-US') })
  expect(element.textContent).toContain('Costly, for the hardest work')
  expect(element.textContent).not.toContain('价格昂贵')
  expect(element.textContent).toContain('No images')
})

it('模型行上的标识用翻译后的文案，没有标识时什么都不显示', async () => {
  const tagged = await mount('zh-CN', createElement(ModelTags, { model: full }))
  expect([...tagged.element.querySelectorAll('span span')].map((tag) => tag.textContent)).toEqual(['推荐', '昂贵'])
  const empty = await mount('zh-CN', createElement(ModelTags, { model: plain }))
  expect(empty.element.textContent).toBe('')
  const onlyContext = await mount('zh-CN', createElement(ModelTags, {
    model: { ...plain, profile: { tags: [], contextWindow: 1000 } },
  }))
  expect(onlyContext.element.textContent).toBe('')
})

it('资料卡只列服务端明确给出的项，未知的能力不显示', async () => {
  const { element } = await mount('en-US', createElement(ModelProfileDetails, {
    model: { ...plain, profile: { tags: [], contextWindow: 1_000_000 } },
  }))
  expect(element.textContent).toContain('Context')
  expect(element.textContent).toContain('1M')
  expect(element.textContent).not.toContain('Multimodal')
  const bare = await mount('en-US', createElement(ModelProfileDetails, {
    model: { ...plain, profile: { tags: ['expensive'] } },
  }))
  expect(bare.element.querySelector('dl')).toBeNull()
})

it('没有资料的模型（第三方提供方的都是）不包资料卡，行的结构不变', async () => {
  const row = createElement('button', { type: 'button' }, 'Plain')
  const { element } = await mount('en-US', createElement(ModelProfileCard, { model: plain, children: row }))
  const button = element.querySelector('button')!
  expect(button.getAttribute('data-state')).toBeNull()
  const wrapped = await mount('en-US', createElement(ModelProfileCard, { model: full, children: row }))
  expect(wrapped.element.querySelector('button')!.getAttribute('data-state')).toBe('closed')
})
