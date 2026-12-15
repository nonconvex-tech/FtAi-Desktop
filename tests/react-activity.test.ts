import { afterEach, expect, it, vi } from 'vitest'
import { createActivity } from '@/stores/react/activity'

afterEach(() => { vi.useRealTimers() })

it('仅主动操作且已同意才记录；按东八区日期、登录态与事件去重，撤回后不补记旧轮次', async () => {
  vi.useFakeTimers({ now: new Date('2026-01-01T15:59:00Z') })
  const events: string[] = []
  let foreground = true, signedIn = false
  const activity = createActivity({
    activityEnabled: async () => false,
    setActivityEnabled: async enabled => enabled,
    foregroundInteraction: () => foreground,
    recordActivity: async event => { events.push(event); return true },
  }, () => signedIn)
  await activity.load()
  activity.interact()
  expect(activity.beginUserTurn()).toBeUndefined()
  await activity.setEnabled(true)
  foreground = false
  activity.interact()
  expect(activity.beginUserTurn()).toBeUndefined()
  expect(events).toEqual([])
  foreground = true
  activity.interact()
  activity.interact()
  activity.beginUserTurn()?.()
  signedIn = true
  activity.interact()
  signedIn = false
  activity.interact()
  vi.setSystemTime(new Date('2026-01-01T16:00:00Z'))
  activity.interact()
  expect(events).toEqual(['app_active', 'chat_success', 'app_active', 'app_active'])
  const finish = activity.beginUserTurn()
  await activity.setEnabled(false)
  await activity.setEnabled(true)
  finish?.()
  activity.interact()
  expect(events.slice(4)).toEqual(['app_active'])
})

it('无记录才询问，选择并保存前不发送；拒绝和同意都不在重启后再问', async () => {
  for (const answer of [true, false]) {
    let choice: boolean | null = null
    const events: string[] = []
    const create = () => createActivity({
      activityEnabled: async () => choice,
      setActivityEnabled: async (value, first) => { choice = first ? choice ?? value : value; return choice },
      foregroundInteraction: () => true,
      recordActivity: async event => { events.push(event); return true },
    }, () => true)
    const activity = create()
    expect(activity.store.getState().needsConsent).toBe(false)
    await activity.load()
    expect(activity.store.getState().needsConsent).toBe(true)
    activity.interact()
    expect(activity.beginUserTurn()).toBeUndefined()
    const saving = activity.setEnabled(answer, true)
    activity.interact()
    await saving
    expect(events).toEqual([])
    expect(activity.store.getState().needsConsent).toBe(false)
    const restarted = create()
    await restarted.load()
    expect(restarted.store.getState()).toMatchObject({ needsConsent: false, enabled: answer })
    restarted.interact()
    expect(events).toEqual(answer ? ['app_active'] : [])
  }
})

it('弹窗不能覆盖另一窗口已保存的拒绝，失败也不隐式同意', async () => {
  for (const failed of [false, true]) {
    const activity = createActivity({
      activityEnabled: async () => null,
      setActivityEnabled: async (_enabled, first) => { if (failed) throw new Error(); return !first },
      foregroundInteraction: () => true,
      recordActivity: async () => true,
    }, () => false)
    await activity.load()
    await activity.setEnabled(true, true)
    expect(activity.store.getState()).toMatchObject({ enabled: false, needsConsent: false, status: failed ? 'saveFailed' : 'ready' })
    expect(activity.beginUserTurn()).toBeUndefined()
  }
})

it('选择读写失败时保持停发，重试成功后仅在下次主动操作记录', async () => {
  let offline = true
  const events: string[] = []
  const activity = createActivity({
    activityEnabled: async () => { if (offline) throw new Error(); return true },
    setActivityEnabled: async enabled => { if (offline) throw new Error(); return enabled },
    foregroundInteraction: () => true,
    recordActivity: async event => { events.push(event); return true },
  }, () => false)
  await activity.load()
  expect(activity.store.getState().status).toBe('loadFailed')
  activity.interact()
  offline = false
  await activity.load()
  offline = true
  const disabling = activity.setEnabled(false)
  activity.interact()
  await disabling
  expect(activity.store.getState().status).toBe('saveFailed')
  activity.interact()
  offline = false
  await activity.setEnabled(false)
  await activity.setEnabled(true)
  expect(events).toEqual([])
  activity.interact()
  expect(events).toEqual(['app_active'])
})
