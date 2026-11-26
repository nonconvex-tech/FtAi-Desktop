import { afterEach, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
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
it('常规设置不暴露隐藏的思考链开关', () => {
  const source = readFileSync(new URL('../packages/client/app/src/client/components/react/settings/GeneralSettings.tsx', import.meta.url), 'utf8')
  expect(source).not.toMatch(/showReasoning|setShowReasoning/)
})
