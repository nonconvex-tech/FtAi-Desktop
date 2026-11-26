/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

/**
 * 地址栏行内补全。
 *
 * 语义移植自 Firefox `browser/components/urlbar/UrlbarProviderAutofill.sys.mjs`
 * （commit 5836a062726f715fda621338a17b51aff30d0a8c，MPL-2.0），来源清单见
 * `packages/client/app/src/client/lib/licenses/upstream-sources.ts`。
 *
 * 为什么按它来：补全是最容易被用户察觉「不对劲」的地方——补到哪、什么时候不补、
 * 输入一半的路径怎么办，用户已经形成肌肉记忆。自研版本的做法是「补到完整地址」，
 * 于是输入 `a.com/doc` 会把 `?utm=...` 之类的尾巴一起补进去；上游的规则是补到下一个
 * 斜杠为止，这样补出来的东西既够用又不会替用户做太多决定。
 */
import { stripUrlPrefix } from "./browser-match";
import type { VisitSearchResult, VisitSuggestion } from "./browser-visit";

/**
 * 参与补全的最低 frecency。
 *
 * 上游的 `SQL_AUTOFILL_FRECENCY_THRESHOLD`：frecency 低于这个值的地址不参与补全，
 * 否则「很久以前偶然点开过一次」的地址会在用户输入时抢走输入框。
 */
export const AUTOFILL_FRECENCY_THRESHOLD = 20;

export interface AutofillMatch {
  /** 写进输入框的完整文本：用户已输入的部分原样保留，补全部分用命中地址的原始大小写。 */
  value: string;
  /** 回车打开的地址——补全后的地址本身（截到下一个斜杠）。 */
  url: string;
  /** 命中的历史地址（未截断）。 */
  matchedUrl: string;
  /** 命中地址的标题；补全被截断时不可用，因为截断后的地址未必对应这个页面。 */
  title: string;
  /** 补全是否只覆盖了地址的一部分（即被截到下一个斜杠）。 */
  truncated: boolean;
}

/** 去掉协议前缀但保留原始大小写与 `www.`，补全要按命中地址的原文回填。 */
function stripScheme(url: string): string {
  return url.replace(/^(?:https?|ftp):\/\//i, "");
}

function schemeOf(url: string): string {
  const match = /^((?:https?|ftp):\/\/)/i.exec(url);
  return match ? match[1] : "";
}

export function computeAutofill(
  input: string,
  history: VisitSearchResult,
  pinnedUrl?: string,
): AutofillMatch | undefined {
  // 上游只在输入是单 token 时补全：带空格的输入已经进入「搜索」语义，
  // 再往输入框里塞地址会让显示内容与实际提交的内容对不上。
  if (!input || /\s/.test(input)) return undefined;
  const strippedInput = stripUrlPrefix(input);
  if (!strippedInput) return undefined;
  const needle = strippedInput.toLowerCase();

  let best: { suggestion: VisitSuggestion; exact: boolean; offset: number; stripped: string } | undefined;
  for (const suggestion of history.urls) {
    if (!/^https?:/i.test(suggestion.url)) continue;
    if ((suggestion.frecency ?? 0) <= AUTOFILL_FRECENCY_THRESHOLD) continue;

    const stripped = stripScheme(suggestion.url);
    const lower = stripped.toLowerCase();
    // 命中的地址可能带 `www.`，而用户几乎不会输它：两种起点都要能补全。
    // `offset` 记录用户输入对应到地址里的实际起点，补全时按它对齐大小写。
    const offset = lower.startsWith(needle) ? 0 : lower.startsWith(`www.${needle}`) ? 4 : -1;
    if (offset < 0) continue;

    const exact = offset + needle.length === stripped.length;
    // 上游按「完全命中优先，其次 frecency」取唯一一条（SQL 里 LIMIT 1）。
    if (
      !best
      || (exact && !best.exact)
      || (exact === best.exact && (suggestion.frecency ?? 0) > (best.suggestion.frecency ?? 0))
    ) {
      best = { suggestion, exact, offset, stripped };
    }
  }

  // 锁定项是本轮按键已经确定的补全目标：异步结果晚到时只能沿用它，
  // 否则补全会在用户眼前跳到另一个地址。
  const pinned = pinnedUrl
    ? history.urls.find((item) => item.url === pinnedUrl)
    : undefined;
  if (pinned) {
    const stripped = stripScheme(pinned.url);
    const lower = stripped.toLowerCase();
    const offset = lower.startsWith(needle) ? 0 : lower.startsWith(`www.${needle}`) ? 4 : -1;
    if (offset >= 0 && (pinned.frecency ?? 0) > AUTOFILL_FRECENCY_THRESHOLD) {
      best = { suggestion: pinned, exact: offset + needle.length === stripped.length, offset, stripped };
    }
  }
  if (!best) return undefined;

  // 补全到「下一个斜杠」为止：`a.com/foo/b` 只补到 `a.com/foo/bar/`，把
  // `bar/` 之后的内容留给用户决定。搜索起点减一是上游写法，用于让斜杠自身
  // 落在搜索范围内（输入刚好停在斜杠前时不至于整段跳过）。
  const typedEnd = best.offset + needle.length;
  const nextSlash = best.stripped.indexOf("/", Math.max(0, typedEnd - 1));
  const completed = nextSlash < 0 ? best.stripped : best.stripped.slice(0, nextSlash + 1);

  return {
    value: input + completed.slice(typedEnd),
    url: schemeOf(best.suggestion.url) + completed,
    matchedUrl: best.suggestion.url,
    title: best.suggestion.title,
    // 补全没覆盖整个地址时不展示页面标题：截断后的地址未必对应这个页面，
    // 挂着原标题会让人以为回车打开的就是那一页。
    truncated: completed.length !== best.stripped.length,
  };
}
