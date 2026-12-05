import type { vi } from 'vitest'
import { createApplicationFixture } from '../helpers/application-fixture'
import { createApplication } from '@/stores/react/application'
import { createFeatureHost } from '@/stores/react/feature-host'
import { createFeatureRegistry } from '@/stores/react/features'
import { createShell } from '@/stores/react/shell'
import { ApplicationProvider } from '@/composables/react/useApplication'
import { CoreMessagesProvider } from '@/composables/react/useCoreMessages'
import { ShellProvider } from '@/composables/react/useShell'
import { TooltipProvider } from '../../packages/design-system/src/index.ts'
import { createElement as h, type ReactNode } from 'react'

/** 局部夹具不连接账号或模型；注入普通函数端口，组件、状态与资源生命周期使用产品实现。 */
export function harnessServices() {
  const plain = ((implementation = () => undefined) => implementation) as typeof vi.fn
  return createApplicationFixture(plain)
}
export async function createHarness(services: Parameters<typeof createApplication>[0], shellServices: Parameters<typeof createShell>[3] = {}) {
  const app = createApplication(services)
  await app.ready
  if (app.store.getState().phase !== 'ready') throw app.store.getState().error
  const registry = createFeatureRegistry(), features = createFeatureHost(registry, app)
  features.start()
  const shell = createShell(app, features, async () => {}, shellServices)
  const wrap = (children: ReactNode) => h(ApplicationProvider, { application: app }, h(CoreMessagesProvider, { messages: app.foundation.messages }, h(ShellProvider, { shell }, h(TooltipProvider, null, children))))
  return { app, shell, wrap, dispose() { shell.dispose(); features.dispose(); registry.dispose(); app.dispose() } }
}
