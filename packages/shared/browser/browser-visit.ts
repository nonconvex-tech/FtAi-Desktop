/**
 * 浏览历史的跨进程数据形状。
 *
 * 放在共享层是因为主进程产出、渲染进程消费；实现（存储与检索）在主进程的
 * `browser-visit-history.ts`，那里不该被渲染进程 import。
 */

/** 地址栏建议：按地址去重，同一个页面访问过多少次也只出一条。 */
export interface VisitSuggestion {
  url: string;
  title: string;
  faviconUrl?: string;
  visitCount: number;
  lastVisitMs: number;
  typedCount?: number;
  /**
   * Places 口径的 frecency，由主进程按逐次访问记录算出。
   *
   * 渲染进程要判断「这条地址够不够格做行内补全」（阈值见 `browser-autofill.ts`），
   * 而它拿不到 visits，所以分数随候选一起下发，而不是让两边各算一套。
   */
  frecency?: number;
}

/** 地址栏一次查询的结果：搜过的词在前，去过的地址在后。 */
export interface VisitSearchResult {
  queries: string[];
  urls: VisitSuggestion[];
}

/** 浏览历史列表里的一条访问记录。 */
export interface VisitListItem {
  url: string;
  title: string;
  faviconUrl?: string;
  visitMs: number;
  transition: "typed" | "link" | "reload";
}

export interface VisitDayGroup {
  /** 本地日期的 YYYY-MM-DD，用作列表 key 与折叠状态的标识 */
  dayKey: string;
  /** 当天零点，交给组件按 locale 格式化成「2026年8月28日」 */
  dayStartMs: number;
  items: VisitListItem[];
}

function localDayKey(date: Date): string {
  const month = `${date.getMonth() + 1}`.padStart(2, "0");
  const day = `${date.getDate()}`.padStart(2, "0");
  return `${date.getFullYear()}-${month}-${day}`;
}

/**
 * 按本地日期分组，组内与组间都是最近的在前。
 *
 * 分组用本地时区而不是 UTC：用户看到的「今天」是他所在时区的今天，
 * 按 UTC 切分会让晚上八点之后的记录跑到第二天去。
 */
export function groupVisitsByDay(items: readonly VisitListItem[]): VisitDayGroup[] {
  const groups = new Map<string, VisitDayGroup>();
  /** `日期\n地址` → 该天这个地址已经收下的那条，用来折叠同一天的重复访问 */
  const seen = new Map<string, VisitListItem>();

  for (const item of [...items].sort((a, b) => b.visitMs - a.visitMs)) {
    const date = new Date(item.visitMs);
    const dayKey = localDayKey(date);
    // 同一天里反复刷同一个页面（数十次都常见）会把当天列表淹掉，只留最近那次。
    // 按完整地址而不是域名或标题去重：同名不同参数的两个页面是两件事。
    const dedupeKey = `${dayKey}\n${item.url}`;
    if (seen.has(dedupeKey)) continue;
    seen.set(dedupeKey, item);

    const existing = groups.get(dayKey);
    if (existing) {
      existing.items.push(item);
      continue;
    }
    const dayStart = new Date(date.getFullYear(), date.getMonth(), date.getDate());
    groups.set(dayKey, { dayKey, dayStartMs: dayStart.getTime(), items: [item] });
  }
  return [...groups.values()];
}
