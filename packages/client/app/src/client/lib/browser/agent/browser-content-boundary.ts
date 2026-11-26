/**
 * 浏览器工具结果里的不可信内容边界：宿主插件 browser（Rust 宿主） 把页面内容包成
 * `<external_browser-来源:nonce>…</external_browser-来源:nonce>` 交给模型（boundary.ts），nonce 由宿主随机生成，
 * 页面伪造的闭合标记逃不出去。界面显示工具结果时只去掉最外一层，格式改动要两边一起改。
 */

/**
 * 最外一层边界包装：整段文字恰好是 `<external_browser-来源:nonce>`、换行、正文、换行、同一个闭合标记。
 * 开闭两个标记的来源与 nonce 必须一字不差（反向引用）；正文贪婪匹配到最后一个闭合标记，所以只认最外一层。
 */
const OUTER_BOUNDARY = /^<external_(browser-[a-z-]+:[0-9a-f]{16,})>\n([\s\S]*)\n<\/external_\1>$/;

/**
 * 工具卡片显示结果时去掉最外层的不可信边界包装，只显示里面的内容（仍按纯文本显示）。
 * 给模型的结果不动——边界是给模型看的。只去最外一层：正文里再有同样形式的文字（网页伪造的、嵌套的）原样保留；
 * 不是这种包装的文本（前后还有别的字、开闭对不上、只有开头）一字不改。
 */
export function unwrapUntrustedPageContent(text: string): string {
  const matched = OUTER_BOUNDARY.exec(text);
  return matched ? matched[2] : text;
}
