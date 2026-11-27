/**
 * 「电脑操控」设置页里「在屏幕上显示操控光标」这一行的状态与动作（纯逻辑）。
 *
 * 开关存在宿主一侧（`cursorSetting` / `setCursorSetting`），默认开：没读到之前、读失败时都显示开着（与宿主的默认一致）。
 * 动作都不抛异常：失败的错误码写进快照的 `error`，失败的是读还是写记在 `failedOn`，写失败时开关回到改之前的值。
 * 插件撤销后迟到的结果不再写回。
 */
import type { ComputerUseHostRemote } from '../host-remote.ts'

export interface CursorSettingSnapshot {
  /** 在屏幕上显示操控光标。 */
  readonly showCursor: boolean
  /** 正在写入：开关禁用，避免连点出两次请求。 */
  readonly saving: boolean
  /** 最近一次失败的错误码；没有失败时为 null。 */
  readonly error: string | null
  /**
   * 最近一次失败的是读（`load`）还是写（`save`）；没有失败时为 null。
   * 设置页按它挑提示：写失败的错误码五花八门（保存失败、宿主断开、remote 抛错折成的内部错误），
   * 从错误码推断会把写失败说成「读取失败、暂按开着显示」。
   */
  readonly failedOn: 'load' | 'save' | null
}

export interface CursorSettingRuntime {
  /** 未变化时返回同一引用，供 useSyncExternalStore 订阅。 */
  getSnapshot(): CursorSettingSnapshot
  subscribe(listener: () => void): () => void
  /** 进设置页时调用：读宿主的开关。 */
  load(): Promise<void>
  /** 用户拨开关。 */
  setShowCursor(show: boolean): Promise<void>
  dispose(): void
}

/** 失败的错误码；remote 自己抛错（不该发生，桥把失败折成结果）时按内部错误。 */
function codeOf(error: unknown): string {
  return typeof error === 'object' && error !== null && typeof (error as { code?: unknown }).code === 'string'
    ? (error as { code: string }).code
    : 'internal'
}

export function createCursorSettingRuntime(
  remote: Pick<ComputerUseHostRemote, 'cursorSetting' | 'setCursorSetting'>,
  warn: (message: string, error: unknown) => void,
): CursorSettingRuntime {
  // 没读到之前显示开着：与宿主的默认一致（文件不存在、坏了都按开着）。
  let snapshot: CursorSettingSnapshot = { showCursor: true, saving: false, error: null, failedOn: null }
  const listeners = new Set<() => void>()
  let disposed = false

  function commit(next: CursorSettingSnapshot): void {
    // 撤销后迟到的结果不再写回；没变化时沿用旧引用（useSyncExternalStore 要求）。
    if (disposed) return
    const unchanged = next.showCursor === snapshot.showCursor
      && next.saving === snapshot.saving
      && next.error === snapshot.error
      && next.failedOn === snapshot.failedOn
    if (unchanged) return
    snapshot = next
    for (const listener of listeners) listener()
  }

  return {
    getSnapshot: () => snapshot,
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    async load() {
      let result
      try {
        result = await remote.cursorSetting()
      } catch (error) {
        result = { ok: false as const, error: { code: codeOf(error), message: String(error) } }
      }
      if (disposed) return
      if (result.ok) {
        commit({ ...snapshot, showCursor: result.value.showCursor, error: null, failedOn: null })
      } else {
        warn('computer-use: reading the cursor setting failed', result.error)
        commit({ ...snapshot, error: result.error.code, failedOn: 'load' })
      }
    },
    async setShowCursor(show) {
      const before = snapshot.showCursor
      // 先显示新值，写入期间禁用开关；写不进去再回到改之前的值。
      commit({ ...snapshot, showCursor: show, saving: true })
      let result
      try {
        result = await remote.setCursorSetting({ showCursor: show })
      } catch (error) {
        result = { ok: false as const, error: { code: codeOf(error), message: String(error) } }
      }
      if (disposed) return
      if (result.ok) {
        commit({ showCursor: result.value.showCursor, saving: false, error: null, failedOn: null })
      } else {
        warn('computer-use: saving the cursor setting failed', result.error)
        commit({ showCursor: before, saving: false, error: result.error.code, failedOn: 'save' })
      }
    },
    dispose() {
      disposed = true
      listeners.clear()
    },
  }
}
