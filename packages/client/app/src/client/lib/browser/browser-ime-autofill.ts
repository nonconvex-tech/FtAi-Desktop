/**
 * 地址栏在中文输入法组合期的补全规则。
 *
 * 组合期输入框里显示的是输入法的预编辑串，它和「拿去匹配的串」并不相同：Apple 拼音会把
 * `ftai` 显示成 `f tai`。所以这里把「查询什么」「允许不允许补全」「挂什么后缀」拆成纯函数，
 * 输入框里怎么摘挂后缀由 `input-suffix.ts` 负责。
 */

/** 组合开始时的输入框快照，整场组合只采集一次。 */
export interface ImeCompositionBase {
  /** 光标（或选区起点）之前的文本；被输入法替换掉的已选中后缀不算在内 */
  before: string;
  /** 光标（或选区终点）之后的文本；非空即中间编辑 */
  after: string;
}

/** 折叠输入法插入的音节分隔空格：只用于匹配和查询，不改显示。 */
export function collapseImePreedit(preedit: string): string {
  return preedit.replace(/\s+/g, "");
}

/** 组合期（或上屏时）应该查询的串，以及这一轮是否允许补全。 */
export function imeCompositionQuery(
  base: ImeCompositionBase,
  text: string,
  phase: "composing" | "committed",
): { query: string; allowAutofill: boolean } {
  // 预编辑串里的空格是输入法的音节分隔，不是用户输入；上屏后的文本已经是真实内容，原样保留。
  const typed = phase === "composing" ? collapseImePreedit(text) : text;
  // 光标在中间属于中间编辑，和普通输入一样不补全；空串（Esc 撤回、拼音删光）等同删除，也不补全。
  const allowAutofill = !base.after && typed.length > 0;
  return { query: base.before + typed + base.after, allowAutofill };
}

/** 补全结果对应到当前查询时，要挂在输入框末尾的后缀；不属于这一轮则返回空串。 */
export function imeAutofillSuffix(
  query: string,
  completion: { input: string; value: string } | undefined,
): string {
  // 补全是异步到达的：预编辑串已经变了的那一轮结果不能挂上来，否则后缀会和输入对不上。
  if (!completion || completion.input !== query) return "";
  if (!completion.value.startsWith(query)) return "";
  return completion.value.slice(query.length);
}
