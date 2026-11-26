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
  const query = needle.trim().toLowerCase();
  if (!query || !text) return [{ text, match: false }];

  const haystack = text.toLowerCase();
  const parts: HighlightPart[] = [];
  let cursor = 0;
  for (;;) {
    const hit = haystack.indexOf(query, cursor);
    if (hit === -1) break;
    if (hit > cursor) parts.push({ text: text.slice(cursor, hit), match: false });
    parts.push({ text: text.slice(hit, hit + query.length), match: true });
    cursor = hit + query.length;
  }
  if (cursor < text.length) parts.push({ text: text.slice(cursor), match: false });
  return parts.length ? parts : [{ text, match: false }];
}
