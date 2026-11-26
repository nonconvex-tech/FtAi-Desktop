/**
 * 在输入法组合进行中摘挂输入框末尾的补全后缀。
 *
 * 做法参考 Chrome Android 地址栏「让输入法看不到补全文本」：每次组合更新前摘掉后缀，
 * 更新后再挂回去。已在 Electron 同版本 Blink（CDP 真实组合态）和 Apple 拼音真机上验证，
 * 两条约束缺一不可：
 *
 * 1. 只能用编辑命令（`execCommand`）改文本。改写 `value` 或 `setRangeText` 会整段替换内部
 *    文本节点，Blink 记录的组合区间随之断开，下一次更新被当成新组合插在错误位置
 *    （实测 `f ttai.chat/`、`ff tai`）。编辑命令只动后缀那一截，组合区间保持完整。
 * 2. 删完必须还原选区。Blink 在派发 `compositionupdate` 之前已把选区设成组合区间，
 *    随后「用新预编辑串替换当前选区」；删后缀需要先选中后缀，不还原就会插到后缀的位置。
 *
 * `execCommand` 虽被标记为废弃，但 Chromium 中仍可用，且没有能保住组合区间的替代 API。
 * 两个函数都会同步或延后派发一次 `input` 事件，调用方需要自行识别并忽略。
 */

/** 用编辑命令删掉末尾后缀，并把选区还原成删除前的位置（即组合区间）。返回是否真的删了。 */
export function removeTrailingSuffix(el: HTMLInputElement, suffix: string): boolean {
  if (!suffix || !el.value.endsWith(suffix)) return false;
  const end = el.value.length;
  const start = end - suffix.length;
  const selectionStart = el.selectionStart ?? start;
  const selectionEnd = el.selectionEnd ?? start;
  el.setSelectionRange(start, end);
  document.execCommand("delete");
  el.setSelectionRange(Math.min(selectionStart, start), Math.min(selectionEnd, start));
  return true;
}

/** 用编辑命令在末尾插入后缀并选中它。 */
export function insertTrailingSuffix(el: HTMLInputElement, suffix: string): void {
  if (!suffix) return;
  const start = el.value.length;
  el.setSelectionRange(start, start);
  document.execCommand("insertText", false, suffix);
  el.setSelectionRange(start, el.value.length);
}
