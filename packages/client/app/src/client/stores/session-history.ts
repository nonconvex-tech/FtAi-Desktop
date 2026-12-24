import type { Message } from '@/types'

/** 合并用的标识：同一轮的消息归在一起；不属于任何一轮的（Goal 提示、本机提示）按宿主记录里的 id，没有时按自己的 id。 */
function keyOf(message: Message): string {
  return message.turnId ?? message.backendItemId ?? message.id
}

/**
 * 重读的历史与内存里的消息合并。顺序以宿主历史为准；内存里也有的整轮或单条就地用内存里的版本，不能用旧读取替换流式输出目标。
 * 只在内存里的（本机提示、宿主还没记下的输入）保持在它后面那一条之前，后面没有宿主记过的就接在最后。
 *
 * 会话退订后再打开会重读历史，这时内存里已经有上次还原的全部消息：每条都要能对上标识，对不上就会重复显示。
 */
export function mergeRestoredHistory(history: Message[], current: readonly Message[]): Message[] {
  if (current.length === 0) return history
  const restored = new Set(history.map(keyOf))
  const kept = new Map<string, Message[]>()
  let local: Message[] = []
  for (const message of current) {
    const key = keyOf(message)
    if (!restored.has(key)) { local.push(message); continue }
    const group = kept.get(key)
    if (group) group.push(...local, message)
    else kept.set(key, [...local, message])
    local = []
  }
  const merged = history.flatMap(message => {
    const key = keyOf(message), group = kept.get(key)
    // 整组在这一轮的第一条历史消息处放下，同一轮其余的历史消息不再出现
    if (group) kept.set(key, [])
    return group ?? [message]
  })
  return [...merged, ...local]
}
