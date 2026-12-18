import type { Message } from '@/types'
import { chatTurnId } from '@/services/chat.service'
import { WORKSPACE_CHANGES_RECORD } from '@/types/host/workspace-changes'
import { userItemId } from './chat-events'
import { userInputFromPrompt } from './prompt-content'
import type { SessionEvent } from './session-events'

// 宿主随请求附加的上下文不单独构成一次用户输入。插话、委派回报、Goal 等其他投递不据此重试。
const contextSources = new Set([
  'agent-instructions', 'runtime-context', 'time-context', 'model-selection', 'working-directory',
  'user-approval', 'skill-catalog', 'skill-invocation', 'pack-mention',
])

/** 气泡可能缺少未投影的工具调用，也可能只是断流报错。只认宿主本会话最后一轮、唯一对应的用户输入及明确的失败收尾。 */
export function confirmsFailedInput(events: readonly SessionEvent[], user: Message): boolean {
  let start = events.length - 1
  while (start >= 0 && events[start]!.type !== 'turn/start') start--
  const first = events[start]
  if (first?.type !== 'turn/start' || chatTurnId(user.sessionId, first.data.turn) !== user.turnId) return false
  let found = false, ended = false
  for (let index = start + 1; index < events.length; index++) {
    const event = events[index]!
    switch (event.type) {
      case 'user/message': {
        const source = event.data.source
        if (contextSources.has(source.kind)) break
        if (source.kind !== 'user' || found || ended || userItemId(event.seq) !== (user.backendItemId ?? user.id)
          || (user.clientUserMessageId !== undefined && user.clientUserMessageId !== source.rpcId)) return false
        // 展开的内置指令可能与气泡原文不同。对于历史附件还要核对不可变的宿主收据。
        const recorded = userInputFromPrompt(event.data.content, {
          sessionId: user.sessionId, idPrefix: `${userItemId(event.seq)}:`, createdAt: event.time, skills: [],
        })
        const files = user.attachments ?? []
        if (recorded.content !== user.content || recorded.attachments.length !== files.length
          || recorded.attachments.some((file, i) => {
            const selected = files[i]!
            return selected.kind !== file.kind || selected.name !== file.name
              || (selected.hostAttachment && (selected.hostAttachment.sessionId !== user.sessionId
                || selected.hostAttachment.attachmentId !== file.hostAttachment?.attachmentId))
          })) return false
        found = true
        break
      }
      case 'step/start':
        if (ended || event.data.step !== 1 || event.data.turn !== first.data.turn) return false
        break
      case 'turn/end':
        if (!found || ended || event.data.turn !== first.data.turn || event.data.reason.kind !== 'error') return false
        ended = true
        break
      // 普通分叉继承的上一轮、未渲染的调用（包括提问）、已落盘的回复或迟到产出都不能直接重试。
      case 'session/end-seed': case 'assistant/message': case 'tool/call': case 'tool/result':
      case 'approval/asked': case 'approval/decided': case 'subagent/catalog': case 'goal/change':
      case 'command/run': case 'compaction/start': case 'deliverables/presented': case WORKSPACE_CHANGES_RECORD:
        return false
    }
  }
  return ended
}
