/** 一条消息的正文最多留多少：开头 {@link HEAD} 字加结尾 {@link TAIL} 字。长邮件的诉求常写在末尾，只留开头会漏。 */
const HEAD = 1400
const TAIL = 600
/** 省略标记最长占的字数：已经摘过的（存收件箱时）再摘一次（给模型时）不再变。 */
const MARK_MAX = 40

/** 过长的正文留一头一尾，中间写明省略了多少字。标记页面与模型都看得到，所以不写哪种语言的话，提示词里说明它的意思。 */
export function excerpt(text: string): string {
  return text.length <= HEAD + TAIL + MARK_MAX ? text : `${text.slice(0, HEAD)}\n[… ${text.length - HEAD - TAIL} …]\n${text.slice(-TAIL)}`
}
