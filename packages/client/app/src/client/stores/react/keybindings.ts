import { createStore } from 'zustand/vanilla'
import { CORE_KEYBINDINGS, comboFromEvent, isEditableTarget, isFeatureKeybinding, isValidCombo, type KeybindingId } from '@/lib/keybinding-utils'
import { createLifetime } from '@/lib/lifetime'
import { logger } from '@/lib/logger'
import type { PersistenceService } from '@/types/persistence'

const STORAGE_KEY = 'settings:keybindings'
interface Action { run: () => void | Promise<void>; defaultKeys?: string; available?: () => boolean }

const isKnownId = (id: string): id is KeybindingId => isFeatureKeybinding(id as KeybindingId) || CORE_KEYBINDINGS.some(binding => binding.id === id)

/** 核心与以后注册的功能命令共用同一分发器；未注册动作不会劫持按键。 */
export function createKeybindings(persistence: PersistenceService) {
  const lifetime = createLifetime(error => logger.error('[react:keybindings] cleanup failed', error))
  const actions = new Map<KeybindingId, Action>()
  const edited = new Set<KeybindingId>()
  let resetBeforeLoad = false
  let ready: Promise<void> | undefined
  let writes = Promise.resolve()
  const store = createStore<{
    recording: boolean
    overrides: Readonly<Partial<Record<KeybindingId, string>>>
    effective: ReadonlyMap<KeybindingId, string>
    byCombo: ReadonlyMap<string, KeybindingId>
  }>(() => ({ recording: false, overrides: {}, effective: new Map(), byCombo: new Map() }))

  function rebuild(overrides = store.getState().overrides) {
    const bindings = [
      ...CORE_KEYBINDINGS.filter(binding => !binding.conditional || actions.has(binding.id)),
      ...[...actions].flatMap(([id, action]) => isFeatureKeybinding(id) && (action.defaultKeys || overrides[id]) ? [{ id, defaultKeys: action.defaultKeys ?? '' }] : []),
    ]
    const effective = new Map<KeybindingId, string>()
    const byCombo = new Map<string, KeybindingId>()
    // 保留原规则：未自定义的别名先登记，主生效键优先于别名。
    for (const binding of bindings) if ('aliasKeys' in binding && !overrides[binding.id]) {
      for (const alias of binding.aliasKeys ?? []) byCombo.set(alias, binding.id)
    }
    for (const binding of bindings) {
      const combo = overrides[binding.id] ?? binding.defaultKeys
      effective.set(binding.id, combo)
      byCombo.set(combo, binding.id)
    }
    store.setState({ overrides, effective, byCombo })
  }
  rebuild()
  function persist() {
    const hydration = ready ?? Promise.resolve()
    const request = writes.then(async () => {
      await hydration
      // 先合并尚未返回的已存键位，再保存完整覆盖表，避免用户早期操作抹掉其他自定义。
      if (!lifetime.disposed) await persistence.set(STORAGE_KEY, { ...store.getState().overrides })
    })
    writes = request.catch(() => {})
    return request
  }
  function run(id: KeybindingId): boolean {
    if (lifetime.disposed || store.getState().recording) return false
    const action = actions.get(id)
    if (!action || !available(action, id)) return false
    try {
      void Promise.resolve(action.run()).catch(error => { if (!lifetime.disposed) logger.error('[react:keybindings] action failed', { id, error }) })
    } catch (error) { logger.error('[react:keybindings] action failed', { id, error }) }
    return true
  }
  function available(action: Action, id: KeybindingId) {
    try { return action.available?.() ?? true }
    catch (error) { logger.error('[react:keybindings] availability failed', { id, error }); return false }
  }
  function handleKeydown(event: KeyboardEvent) {
    if (lifetime.disposed || store.getState().recording || event.defaultPrevented || event.isComposing || event.keyCode === 229 || event.repeat) return
    // 模态/菜单中的键盘先交给该层，不能背后切走会话或创建侧聊。
    if ((event.target as Element | null)?.closest?.('[role="dialog"],[role="menu"],[role="listbox"]')) return
    const combo = comboFromEvent(event)
    if (!combo || (isEditableTarget(event) && !combo.startsWith('mod+') && !combo.startsWith('ctrl+'))) return
    const id = store.getState().byCombo.get(combo)
    const action = id ? actions.get(id) : undefined
    if (id && action && available(action, id)) { event.preventDefault(); run(id) }
  }

  return {
    store, run,
    registerAction(id: KeybindingId, run: Action['run'], defaultKeys?: string, available?: () => boolean) {
      if (lifetime.disposed) return () => {}
      if (actions.has(id)) throw new Error('keybinding_action_duplicate')
      if (defaultKeys !== undefined && !isValidCombo(defaultKeys)) throw new Error('keybinding_invalid_combo')
      const action = { run, defaultKeys, available }
      actions.set(id, action)
      rebuild()
      return () => {
        // 同 id 可能已经重新登记，旧所有者迟到的撤销不能删掉新动作。
        if (actions.get(id) !== action) return
        actions.delete(id)
        if (!lifetime.disposed) rebuild()
      }
    },
    connect(): Promise<void> {
      if (ready || lifetime.disposed) return ready ?? Promise.resolve()
      if (typeof window !== 'undefined') {
        window.addEventListener('keydown', handleKeydown)
        lifetime.add(() => { window.removeEventListener('keydown', handleKeydown) })
      }
      ready = persistence.get<unknown>(STORAGE_KEY, {}).then(saved => {
        if (lifetime.disposed) return
        const next: Partial<Record<KeybindingId, string>> = {}
        if (!resetBeforeLoad && saved && typeof saved === 'object' && !Array.isArray(saved)) {
          for (const [savedId, combo] of Object.entries(saved)) {
            // 延续两代旧自定义键位；若同时存在，始终以新版为准，不依赖 JSON 键顺序。
            const legacy = savedId === 'toggleTerminal' || savedId === 'toggleBottomDock'
            if (legacy && ('focusTerminal' in saved || (savedId === 'toggleTerminal' && 'toggleBottomDock' in saved))) continue
            const id = legacy ? 'focusTerminal' : savedId
            if (isKnownId(id) && typeof combo === 'string' && isValidCombo(combo)) next[id] = combo
          }
        }
        // 加载期间用户改过的键位逐项合并，不能丢掉其余已保存的自定义；resetAll 则明确覆盖全部。
        for (const id of edited) {
          const combo = store.getState().overrides[id]
          if (combo === undefined) delete next[id]
          else next[id] = combo
        }
        rebuild(next)
      }).catch(error => { if (!lifetime.disposed) logger.warn('[react:keybindings] preferences unavailable', error) })
      return ready
    },
    async setBinding(id: KeybindingId, combo: string) {
      if (lifetime.disposed) return
      if (!isValidCombo(combo)) throw new Error('keybinding_invalid_combo')
      if (!isKnownId(id)) throw new Error('keybinding_unknown_action')
      edited.add(id)
      const next = { ...store.getState().overrides }
      const defaultKeys = CORE_KEYBINDINGS.find(binding => binding.id === id)?.defaultKeys ?? actions.get(id)?.defaultKeys
      if (combo === defaultKeys) delete next[id]
      else next[id] = combo
      rebuild(next)
      await persist()
    },
    async resetBinding(id: KeybindingId) {
      if (lifetime.disposed) return
      edited.add(id)
      const next = { ...store.getState().overrides }
      delete next[id]
      rebuild(next)
      await persist()
    },
    async resetAll() {
      if (lifetime.disposed) return
      resetBeforeLoad = true
      edited.clear()
      rebuild({})
      await persist()
    },
    setRecording(recording: boolean) { if (!lifetime.disposed) store.setState({ recording }) },
    findConflict(combo: string, excludeId: KeybindingId) {
      const owner = store.getState().byCombo.get(combo)
      return owner && owner !== excludeId ? owner : null
    },
    dispose() { lifetime.dispose(); actions.clear() },
  }
}
