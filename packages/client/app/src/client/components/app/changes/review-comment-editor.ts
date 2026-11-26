export type ReviewCommentEditorKeyAction = "submit" | "newline";

type EditorKeyEvent = Pick<
  KeyboardEvent,
  "key" | "isComposing" | "metaKey" | "ctrlKey" | "shiftKey" | "altKey"
>;

/**
 * 评论编辑框的 Enter 语义：裸 Enter 提交，Command/Ctrl+Enter 插入换行。
 * 输入法组合中的 Enter 是在确认候选词，不能当提交；Shift/Alt+Enter 交给浏览器默认行为。
 */
export function reviewCommentEditorKeyAction(event: EditorKeyEvent): ReviewCommentEditorKeyAction | null {
  if (event.key !== "Enter" || event.isComposing) return null;
  if (event.metaKey || event.ctrlKey) return "newline";
  if (event.shiftKey || event.altKey) return null;
  return "submit";
}
