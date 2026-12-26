import { createStore } from 'zustand/vanilla'
import { filePathKey } from '@/lib/path-display'
import type { ReactWorkbench } from './workbench'
import type { SaveProblem } from './open-files'
import type { PanelKinds, SavedTab } from './panel-kinds'
import type { PanelScopes, PanelTab } from './panel-state'

/** 关标签前要用户决定的文件：手动保存的可以现在保存，保存没成功的只能放弃或回去处理。 */
interface FileClosePrompt {
  tabId: string
  path: string
  reason: 'manual' | SaveProblem['kind']
}
export type FileCloseAnswer = 'save' | 'discard' | 'cancel'
/** 关掉的一个标签：原来的位置，和当时排在它右边的标签。 */
interface ClosedTab {
  id: string
  tab: SavedTab
  index: number
  rightIds: string[]
}
/** 每个作用域记住最近关掉的多少个，供重新打开。 */
const CLOSED_LIMIT = 20
export const sameFile = (a: string, b: string) => filePathKey(a) === filePathKey(b)

/** 关标签的流程：侧聊先确认，没保存的文件先写完或问用户，都定了才真的关，并记下来供重新打开。 */
export function createPanelClosing(
  kinds: PanelKinds,
  files: ReactWorkbench['files'] | undefined,
  confirmation: { skip: boolean; remember(): void },
  panels: {
    scopes(): PanelScopes
    find(id: string): { key: string; tab: PanelTab } | undefined
    remove(ids: readonly string[]): void
    /** 回到这个标签，让用户处理。 */
    show(id: string): void
    disposed(): boolean
  }
) {
  const store = createStore(() => ({
    /** 等用户确认要关的标签，里面有侧聊。 */
    sideChats: [] as readonly string[],
    file: null as FileClosePrompt | null
  }))
  const closed = new Map<string, ClosedTab[]>()
  let skip = confirmation.skip,
    answer: ((value: FileCloseAnswer) => void) | undefined

  /** 这些标签关掉（或换成别的文件）后，第一个会丢掉改动的文件。别的标签还开着同一个文件时改动仍在那里，不算。 */
  function unsavedFile(ids: readonly string[], ignored: readonly string[] = []) {
    const open = [...panels.scopes().values()].flatMap((scope) =>
        scope.side.flatMap((tab) => (tab.kind === 'file' && tab.path ? [tab] : []))),
      staying = [...open.flatMap((tab) => (ids.includes(tab.id) ? [] : [tab.path])), ...ignored]
    for (const tab of open) {
      if (!ids.includes(tab.id) || staying.some((path) => sameFile(path, tab.path))) continue
      const reason = files?.unsaved(tab.path)
      if (reason) return { tabId: tab.id, path: tab.path, reason }
    }
    return undefined
  }
  function ask(prompt: FileClosePrompt) {
    answer?.('cancel')
    store.setState({ file: prompt })
    return new Promise<FileCloseAnswer>((resolve) => {
      answer = (value) => {
        answer = undefined
        store.setState({ file: null })
        resolve(value)
      }
    })
  }
  /**
   * 能自动保存的写完，剩下的逐个问。返回 false 时一个标签都不关。
   * 每一步之后都按最新状态重新判断：等待期间用户可能又输入，「保存」也可能遇到冲突而要换一种问法。
   */
  async function settle(ids: readonly string[]) {
    const discarded: string[] = []
    for (let item = unsavedFile(ids); item; item = unsavedFile(ids, discarded)) {
      const { tabId, path, reason } = item
      if (reason === 'pending') {
        await files!.settle(path)
        continue
      }
      const choice = await ask({ tabId, path, reason })
      if (choice === 'save') await files!.save(path)
      else if (choice === 'discard') discarded.push(path)
      else {
        panels.show(tabId)
        return false
      }
    }
    for (const path of discarded) files!.forget(path)
    return !panels.disposed()
  }
  function finish(ids: readonly string[]) {
    for (const id of ids) {
      const { key, tab } = panels.find(id)!,
        saved = kinds.of(tab.kind)?.save?.(tab)
      if (!saved) continue
      const side = panels.scopes().get(key)!.side.map((tab) => tab.id),
        index = side.indexOf(id)
      closed.set(key, [...(closed.get(key) ?? []), { id, tab: saved, index, rightIds: side.slice(index + 1) }].slice(-CLOSED_LIMIT))
    }
    panels.remove(ids)
  }
  function close(ids: readonly string[], confirmed = false) {
    const open = (list: readonly string[]) => list.filter((id) => !!panels.find(id)),
      closing = open(ids)
    if (!confirmed && !skip && closing.some((id) => panels.find(id)!.tab.kind === 'sideChat')) {
      store.setState({ sideChats: closing })
      return
    }
    store.setState({ sideChats: [] })
    if (unsavedFile(closing)) void settle(closing).then((ok) => { if (ok) finish(open(closing)) })
    else finish(closing)
  }

  return {
    store,
    close,
    unsavedFile,
    /** 标签里的改动自己写不进磁盘，要用户决定；这时不能把标签换成别的文件。 */
    needsAnswer(id: string) {
      const reason = unsavedFile([id])?.reason
      return !!reason && reason !== 'pending'
    },
    answerFile: (value: FileCloseAnswer) => answer?.(value),
    confirmSideChats(remember: boolean) {
      if (remember) {
        skip = true
        confirmation.remember()
      }
      close(store.getState().sideChats, true)
    },
    cancelSideChats: () => store.setState({ sideChats: [] }),
    /** 标签已经从别处关掉了，不用再问。 */
    drop(ids: ReadonlySet<string>) {
      const { sideChats } = store.getState()
      if (sideChats.some((id) => ids.has(id))) store.setState({ sideChats: sideChats.filter((id) => !ids.has(id)) })
    },
    /** 换会话或退出：没答的都算取消。 */
    cancel() {
      store.setState({ sideChats: [] })
      answer?.('cancel')
    },
    /** 恢复最近关掉的一个；已经重新打开过的（文件、单例）恢复不出来，接着恢复再前一个。`before` 是它该排在哪个标签前面。 */
    reopen(key: string) {
      const stack = closed.get(key) ?? []
      for (let item = stack.pop(); item; item = stack.pop()) {
        const { id, rightIds, index } = item,
          side = panels.scopes().get(key)?.side ?? [],
          tab = kinds.of(item.tab.kind)?.restore?.(item.tab, key, side, false)
        if (!tab) continue
        // 恢复出来的标签换了 id：排在它左边、还没恢复的那些也要认得它
        for (const other of stack) other.rightIds = other.rightIds.map((right) => (right === id ? tab.id : right))
        // 成组关闭后数组已经缩短，先找仍在场的右邻居；直接用旧下标会把后重开的标签插错位置。
        const others = side.filter((other) => other.id !== tab.id)
        return { tab, before: rightIds.find((right) => others.some((other) => other.id === right)) ?? others[index]?.id }
      }
      return undefined
    }
  }
}
