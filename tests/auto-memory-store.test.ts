import { afterEach, expect, test, vi } from 'vitest'
import { AutoMemoryError } from '@/services/auto-memory.service'
import { settingsFixture } from './helpers/react-settings'
const cleanup: (() => void)[] = []
afterEach(() => { cleanup.splice(0).forEach(dispose => dispose()) })
test('读宿主的开关，改了之后重读', async () => {
  const f = await settingsFixture(); cleanup.push(f.app.dispose)
  f.personal.memory.isEnabled.mockResolvedValueOnce(true).mockResolvedValueOnce(false)
  await f.app.personalSettings!.loadMemory()
  expect(f.app.personalSettings!.store.getState().memoryEnabled).toBe(true)
  await f.app.personalSettings!.setMemory(false)
  expect(f.personal.memory.setEnabled).toHaveBeenCalledWith(false)
  expect(f.app.personalSettings!.store.getState().memoryEnabled).toBe(false)
})
test('开关文件读不了时带上原因；其余失败给笼统的说明', async () => {
  const f = await settingsFixture(); cleanup.push(f.app.dispose)
  f.personal.memory.isEnabled.mockRejectedValueOnce(new AutoMemoryError('stateUnreadable', 'memories.json is not valid JSON'))
  await f.app.personalSettings!.loadMemory()
  expect(f.app.personalSettings!.store.getState().memoryLoaded).toBe(false)
  expect(f.app.foundation.notices.store.getState().notices[0]?.message).toBe(f.app.foundation.messages.t('settings.personalization.memory.auto.stateUnreadable', { detail: 'memories.json is not valid JSON' }))
  await f.app.personalSettings!.loadMemory()
  f.personal.memory.setEnabled.mockRejectedValueOnce(new AutoMemoryError('failed', 'connection closed'))
  await f.app.personalSettings!.setMemory(true)
  expect(f.app.foundation.notices.store.getState().notices[0]?.message).toBe(f.app.foundation.messages.t('settings.personalization.memory.auto.updateFailed'))
})

test('定期整理记忆开关默认开启，可读取并切换', async () => {
  const f = await settingsFixture(); cleanup.push(f.app.dispose)
  f.personal.memory.isAutoConsolidateEnabled!.mockResolvedValueOnce(true).mockResolvedValueOnce(false)
  await f.app.personalSettings!.loadAutoConsolidate()
  expect(f.app.personalSettings!.store.getState().autoConsolidateEnabled).toBe(true)
  await f.app.personalSettings!.setAutoConsolidate(false)
  expect(f.personal.memory.setAutoConsolidateEnabled).toHaveBeenCalledWith(false)
  expect(f.app.personalSettings!.store.getState().autoConsolidateEnabled).toBe(false)
})
