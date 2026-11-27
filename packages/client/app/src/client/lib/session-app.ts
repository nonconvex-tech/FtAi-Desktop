import type { Session } from '@/types'

/** 不列出的会话（建会话时给了 `listed: false`）：不进侧栏、搜索与对话选择。 */
export function unlisted(session: Pick<Session, 'app'> | undefined): boolean {
  return session?.app?.listed === false
}

/**
 * 外部应用声明不列出的会话（`ftai app` 建会话时给了 `listed: false`）：里面有应用自己的内容，只该在应用里看。
 * 经通知等入口打开时只读，输入框换成去应用里查看的提示，不能发送、编辑、分叉或开侧聊。
 * 一方插件建的不列出的会话（`editable`）不在此列：它们从插件自己的页面打开，照常能对话。
 */
export function appOnly(session: Pick<Session, 'app'> | undefined): boolean {
  return unlisted(session) && !session?.app?.editable
}
