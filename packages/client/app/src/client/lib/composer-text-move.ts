/**
 * 输入框内部拖动选中文字（修 bug B2 · P2）。
 *
 * 输入框接管拖放后只插纯文字；如果不专门处理，自己拖动选中的文字就会从「移动」退化成「复制」。
 * 这里按偏移换算出「先删原选区、再在落点插入」的方案（同 codex 保持移动语义）。
 */

/** 编辑器序列化文本里的一段区间，start ≤ end。 */
export interface EditorTextRange {
  start: number;
  end: number;
}

/** 移动方案：先删掉原选区，再在删除后的文本里插入。 */
export interface EditorTextMovePlan {
  deleteStart: number;
  deleteEnd: number;
  /** 已按删除扣掉原选区长度后的插入位置。 */
  insertAt: number;
}

/**
 * 原选区为空、或落点在原选区内部及两端时不算移动（与浏览器默认行为一致：拖回原处什么都不变）。
 * 先删后插：落点在原选区之后时，删除会让落点前移原选区的长度。
 */
export function planEditorTextMove(source: EditorTextRange, dropOffset: number): EditorTextMovePlan | null {
  const length = source.end - source.start;
  if (length <= 0) return null;
  if (dropOffset >= source.start && dropOffset <= source.end) return null;
  return {
    deleteStart: source.start,
    deleteEnd: source.end,
    insertAt: dropOffset > source.end ? dropOffset - length : dropOffset,
  };
}

/** 按方案在纯文本层面完成移动，光标停在插入内容之后；原生编辑命令不可用时的兜底与编辑框都用它。 */
export function applyEditorTextMove(
  value: string,
  plan: EditorTextMovePlan,
  text: string,
): { value: string; caret: number } {
  const removed = `${value.slice(0, plan.deleteStart)}${value.slice(plan.deleteEnd)}`;
  return {
    value: `${removed.slice(0, plan.insertAt)}${text}${removed.slice(plan.insertAt)}`,
    caret: plan.insertAt + text.length,
  };
}

/**
 * 在落点插入纯文字：外部拖入、主输入框与编辑框之间互拖都按「复制」处理，原处不删。
 * 落点来自 DOM 换算，异常时夹到文本范围内，宁可插在边上也不丢字。
 */
export function applyEditorTextInsert(
  value: string,
  at: number,
  text: string,
): { value: string; caret: number } {
  const offset = Math.min(Math.max(at, 0), value.length);
  return {
    value: `${value.slice(0, offset)}${text}${value.slice(offset)}`,
    caret: offset + text.length,
  };
}
