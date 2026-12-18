import type { ChatSkill, ChatUserInput, Message } from '@/types'

// 编辑器会重新组装 Skill 芯片，显示名跟随语言变化。按实际调用顺序核对身份，不能按名称去重。
function sameSkills(original: readonly ChatSkill[], edited: readonly ChatSkill[]): boolean {
  return original.length === edited.length && original.every((skill, index) => {
    const next = edited[index]!
    return skill.id === next.id && skill.name === next.name && skill.path === next.path
      && skill.scope === next.scope && skill.pluginId === next.pluginId
  })
}

/** 此处比较的是提交载荷。附件仍用原始收据，不能把稍后解析出的临时文件路径当作用户修改。 */
function sameEditInput(message: Message, input: ChatUserInput): boolean {
  return message.content === input.content
    && JSON.stringify(message.attachments ?? []) === JSON.stringify(input.attachments)
    && JSON.stringify(message.references ?? []) === JSON.stringify(input.references)
    && JSON.stringify(message.reviewComments ?? []) === JSON.stringify(input.reviewComments)
    && sameSkills(message.skills ?? [], input.skills)
}

/** 原会话只接续最后一轮的单条失败请求。插话、后续自动轮次、部分输出或任何执行痕迹都保留原有编辑接替语义。 */
export function isUnchangedFailedInput(messages: readonly Message[], original: Message, input: ChatUserInput): boolean {
  const user = messages[messages.length - 2], answer = messages[messages.length - 1]
  if (original.role !== 'user' || !original.turnId || user?.role !== 'user' || user.status !== 'done' || user.id !== original.id
    || user.sessionId !== original.sessionId || user.turnId !== original.turnId || user.promptDigest
    || user.backendItemId !== original.backendItemId || user.clientUserMessageId !== original.clientUserMessageId
    || answer?.role !== 'assistant' || answer.sessionId !== user.sessionId || answer.turnId !== user.turnId
    || answer.status !== 'error' || answer.error?.type !== 'failure' || answer.operation !== 'turn'
    || answer.interruption || answer.retryState?.status === 'retrying') return false
  // 实时消息关联前端 id，历史回放关联宿主条目 id；两者都必须能指回这一条真实输入。
  const replyTo = answer.responseToClientUserMessageId
  if (!replyTo || (replyTo !== user.id && replyTo !== user.clientUserMessageId)) return false
  if (messages.some((message, index) => index < messages.length - 2 && message.turnId === user.turnId)) return false
  if (answer.content || answer.reasoning || answer.steps?.length || answer.items?.length || answer.blocks?.some(block => block.type !== 'error')
    || answer.report || answer.turnChanges || answer.presentedFiles?.length || answer.stockCardSnapshots?.length || answer.completedGoalRounds !== undefined) return false
  return sameEditInput(original, input) && sameEditInput(user, input)
}
