import { act, createElement as h, type ReactNode } from 'react'
import { createRoot } from 'react-dom/client'
import { vi } from 'vitest'
import { createApplication } from '@/stores/react/application'
import { createFeatureRegistry } from '@/stores/react/features'
import { createFeatureHost } from '@/stores/react/feature-host'
import { createShell } from '@/stores/react/shell'
import { ApplicationProvider } from '@/composables/react/useApplication'
import { CoreMessagesProvider } from '@/composables/react/useCoreMessages'
import { ShellProvider } from '@/composables/react/useShell'
import { TooltipProvider } from '@/components/react/ui/Tooltip'
import { ChatFeatures } from '@/components/react/chat/context'
import { applicationFixture } from './react-application'
import './no-layout'

/** 渲染产品组件，仅在服务边界换入可观测端口；每个用例独立拥有应用、注册表与 DOM 根。 */
/** `shellServices`：传给壳层的服务（例如右栏偏好），不给时与产品默认相同。 */
export async function renderFixture(f = applicationFixture(), shellServices: Parameters<typeof createShell>[3] = {}) {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }))
  // 局部夹具只使用带引号的固定路径属性值；此处为 jsdom 补齐属性选择器所需的浏览器端口。
  vi.stubGlobal('CSS', { escape: (value: string) => JSON.stringify(value).slice(1, -1) })
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  const app = createApplication(f.services)
  await app.ready
  const registry = createFeatureRegistry(), features = createFeatureHost(registry, app), shell = createShell(app, features, undefined, shellServices)
  features.start()
  await app.foundation.preferences.setLocale('zh-CN')
  const el = document.createElement('div'); document.body.append(el)
  const root = createRoot(el)
  return { ...f, app, registry, features, shell, el,
    async render(content: ReactNode) { await act(async () => root.render(h(ApplicationProvider, { application: app }, h(CoreMessagesProvider, { messages: app.foundation.messages }, h(ShellProvider, { shell }, h(ChatFeatures, { host: features }, h(TooltipProvider, null, content))))))) },
    async dispose() { await act(async () => root.unmount()); shell.dispose(); features.dispose(); registry.dispose(); app.dispose(); el.remove() },
  }
}
export const settleRender = () => act(async () => { for (let i = 0; i < 10; i++) await Promise.resolve() })
