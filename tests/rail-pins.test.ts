import { expect, it, vi } from 'vitest'
import { createRailPins } from '@/stores/react/rail-pins'

vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }))

function fixture(saved: string[] = []) {
  const preferences = { readPinnedRail: vi.fn(() => saved), writePinnedRail: vi.fn() }
  return { preferences, pins: createRailPins(preferences) }
}

it('固定按先后追加、重复固定不改变位置，取消固定只删这一项；每次变化都写回本机偏好', () => {
  const { pins, preferences } = fixture()
  expect(pins.store.getState().pinned).toEqual([])
  pins.pin('notes'); pins.pin('tasks'); pins.pin('notes')
  expect(pins.store.getState().pinned).toEqual(['notes', 'tasks'])
  expect(preferences.writePinnedRail).toHaveBeenLastCalledWith(['notes', 'tasks'])
  pins.unpin('notes')
  expect(pins.store.getState().pinned).toEqual(['tasks'])
  expect(preferences.writePinnedRail).toHaveBeenLastCalledWith(['tasks'])
  // 取消没固定的、重复取消都不写偏好
  const calls = preferences.writePinnedRail.mock.calls.length
  pins.unpin('notes')
  expect(preferences.writePinnedRail).toHaveBeenCalledTimes(calls)
})

it('启动时读回已固定的顺序；读或写失败只记日志，不影响使用', () => {
  expect(fixture(['a', 'b']).pins.store.getState().pinned).toEqual(['a', 'b'])
  const broken = {
    readPinnedRail: () => { throw new Error('denied') },
    writePinnedRail: () => { throw new Error('denied') },
  }
  const pins = createRailPins(broken)
  expect(pins.store.getState().pinned).toEqual([])
  expect(() => pins.pin('a')).not.toThrow()
  expect(pins.store.getState().pinned).toEqual(['a'])
  // 不给偏好时只存在内存里
  const memory = createRailPins()
  memory.pin('a')
  expect(memory.store.getState().pinned).toEqual(['a'])
})
