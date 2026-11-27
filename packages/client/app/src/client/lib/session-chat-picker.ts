import type { Session } from "@/types";
import { unlisted } from "./session-app";

export const AUTOMATION_CHAT_TITLE_MATCH_THRESHOLD = 0.6;
const AUTOMATION_CHAT_RECENT_LIMIT = 8;
const SEARCH_SEPARATOR_RE = /[\p{P}\p{S}\s]+/gu;
const HAN_QUERY_RE = /^\p{Script=Han}{2,}$/u;
const HAN_CHAR_RE = /\p{Script=Han}/gu;

/** 已安排任务能投递到的已有对话：没归档、已建好，也不是外部应用声明不列出的（那种对话只在应用里继续）。 */
export function isAutomationChatCandidate(session: Session): boolean {
  return !session.archived && !session.pending && !unlisted(session);
}

export function recentAutomationChatSessions(sessions: readonly Session[]): Session[] {
  return [...sessions]
    // Array.prototype.sort 已稳定，同一互动时间自然保留会话原顺序。
    .sort((left, right) => right.updatedAt - left.updatedAt)
    .slice(0, AUTOMATION_CHAT_RECENT_LIMIT);
}

function normalizeChatTitleSearch(value: string): string {
  return value
    .normalize("NFKC")
    .toLocaleLowerCase()
    .replace(SEARCH_SEPARATOR_RE, " ")
    .trim();
}

function longestOrderedHanMatch(query: string, title: string): number {
  const queryChars = [...query];
  const titleChars = title.match(HAN_CHAR_RE) ?? [];
  const lengths = Array.from({ length: titleChars.length + 1 }, () => 0);
  for (const queryChar of queryChars) {
    let diagonal = 0;
    for (let index = 1; index <= titleChars.length; index += 1) {
      const above = lengths[index]!;
      lengths[index] = queryChar === titleChars[index - 1]
        ? diagonal + 1
        : Math.max(lengths[index]!, lengths[index - 1]!);
      diagonal = above;
    }
  }
  return lengths[titleChars.length]!;
}

type AutomationSearchItem = { title: string } | { name: string };

export function searchAutomationChatSessions<T extends AutomationSearchItem>(
  sessions: readonly T[],
  query: string,
  threshold = AUTOMATION_CHAT_TITLE_MATCH_THRESHOLD,
): T[] {
  const normalizedQuery = normalizeChatTitleSearch(query);
  if (!normalizedQuery) return [];
  const keywords = normalizedQuery.split(" ");
  const useHanFallback = HAN_QUERY_RE.test(normalizedQuery);

  return sessions
    .map((session, index) => {
      const title = "title" in session ? session.title : session.name;
      const normalizedTitle = normalizeChatTitleSearch(title);
      const keywordCoverage = keywords.filter((keyword) => (
        normalizedTitle.includes(keyword)
      )).length / keywords.length;
      const keywordMatch = keywordCoverage >= threshold;
      // 中文标题常插入“化、计划”等词；仅在整词未达阈值时用有序按字匹配兜底。
      const hanMatchLength = !keywordMatch && useHanFallback
        ? longestOrderedHanMatch(normalizedQuery, normalizedTitle)
        : 0;
      const hanCoverage = hanMatchLength / [...normalizedQuery].length;
      if (!keywordMatch && (hanMatchLength < 2 || hanCoverage < threshold)) return null;
      return {
        item: session,
        index,
        exact: normalizedTitle === normalizedQuery,
        prefix: normalizedTitle.startsWith(normalizedQuery),
        substring: normalizedTitle.includes(normalizedQuery),
        keywordMatch,
        coverage: keywordMatch ? keywordCoverage : hanCoverage,
        titleLength: [...normalizedTitle].length,
      };
    })
    .filter((item): item is NonNullable<typeof item> => item !== null)
    .sort((left, right) => (
      Number(right.exact) - Number(left.exact)
      || Number(right.prefix) - Number(left.prefix)
      || Number(right.substring) - Number(left.substring)
      || Number(right.keywordMatch) - Number(left.keywordMatch)
      || right.coverage - left.coverage
      || left.titleLength - right.titleLength
      || left.index - right.index
    ))
    .map(({ item }) => item);
}
