import { useStore } from 'zustand'
import { createStore } from 'zustand/vanilla'
import { useApplication } from './useApplication'
import { useOptionalShell } from './useShell'

const NO_PANELS = createStore(() => ({ mainSessionId: null as string | null }))

/**
 * 主列正在显示的会话。首页就是当前会话；已安排页是右栏选中的会话，而首页的当前会话保持不变。
 * 主列里的功能（子 agent、侧聊来源、插件拿到的会话等）都按它工作，不直接读 `currentSessionId`，
 * 否则在已安排页会作用到首页那条会话上。没有应用外壳（单独挂载聊天）时退回当前会话。
 */
export function useMainSessionId(): string | null {
  const app = useApplication(), shell = useOptionalShell()
  const current = useStore(app.workspace.store, state => state.currentSessionId)
  const main = useStore(shell?.panels.store ?? NO_PANELS, state => state.mainSessionId)
  return shell ? main : current
}
