/** 一段文本按匹配拆开后的片段，用于在联想列表里强调命中的字符。 */
export interface HighlightPart {
  text: string;
  match: boolean;
}

/**
 * 把文本按匹配片段拆开。
 *
 * 返回结构化片段而不是拼好的 HTML：调用方逐段渲染成节点即可，
 * 不必 dangerouslySetInnerHTML——标题和 URL 都来自网页，拼 HTML 等于开一个注入口子。
 */
export function highlightMatches(text: string, needle: string): HighlightPart[] {
  const query = needle.trim();
  if (!query || !text) return [{ text, match: false }];

  // 用不区分大小写的正则定位：对原文直接取下标，个别字符转小写后长度会变，不能先转小写再切原文。
  const pattern = new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "giu");
  const parts: HighlightPart[] = [];
  let cursor = 0;
  for (const hit of text.matchAll(pattern)) {
    if (hit.index > cursor) parts.push({ text: text.slice(cursor, hit.index), match: false });
    parts.push({ text: hit[0], match: true });
    cursor = hit.index + hit[0].length;
  }
  if (cursor < text.length) parts.push({ text: text.slice(cursor), match: false });
  return parts;
}
