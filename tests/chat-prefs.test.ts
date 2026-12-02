import { afterEach, expect, it } from 'vitest'
import { createApplication } from '@/stores/react/application'
import { applicationFixture } from './helpers/react-application'
const cleanup: (() => void)[] = []
afterEach(() => cleanup.splice(0).forEach(dispose => dispose()))
it.each([false, true])('从旧隐藏配置键恢复思考链显示 %s，不把它做成普通设置开关', async value => {
  const f = applicationFixture()
  f.services.foundation.persistence.get.mockImplementation(async (key, fallback) => key === 'chat:show-reasoning' ? value : fallback)
  const app = createApplication(f.services); cleanup.push(app.dispose); await app.ready
  expect(app.workspace.store.getState().showReasoning).toBe(value)
  expect(f.services.foundation.persistence.get).toHaveBeenCalledWith('chat:show-reasoning', false)
})
