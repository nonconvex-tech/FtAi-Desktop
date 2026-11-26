/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

/**
 * 地址栏候选的匹配判定。
 *
 * 按 Firefox Places 的 `AUTOCOMPLETE_MATCH` 语义移植，来源 mozilla/application-services
 * `components/places/src/match_impl.rs`（commit 237db6d2b7b766e7b8996c768db52ab6c1ab6a7f，MPL-2.0）。
 *
 * 为什么不自研匹配：匹配档位直接决定「输入 a.com 时哪些地址算命中、算多强的命中」。
 * 上游把这件事定义成两件事的组合——先按分隔与大小写切词，再按档位决定是要求词首、
 * 要求开头、还是允许任意位置；自己写一套，边界情况（CamelCase、URL 里的百分号编码、
 * 中文标题、末尾带斜杠的输入）几乎必然和主流行为对不上。
 */
/**
 * 匹配档位。取值与上游 `MatchBehavior` 的枚举一一对应（上游是 repr(u32)）。
 */
export const matchBehavior = {
  /** 任意位置命中即可。 */
  Anywhere: 0,
  /** 先只认词首，命中不足时再放宽到任意位置——上游在 SQL 层分两趟查询实现。 */
  BoundaryAnywhere: 1,
  /** 只认词首。 */
  Boundary: 2,
  /** 只认开头，忽略大小写。 */
  Beginning: 3,
  /** 只认开头，且区分大小写。 */
  BeginningCaseSensitive: 4,
  /** 任意位置命中，但地址不做协议剥离与百分号解码。 */
  AnywhereUnmodified: 5,
} as const;

export type MatchBehavior = (typeof matchBehavior)[keyof typeof matchBehavior];

/** 只搜索前 255 个字符；上游对 URL 与标题都截断到这个长度。 */
export const MAX_CHARS_TO_SEARCH_THROUGH = 255;

/**
 * 搜索哪些字段。
 *
 * 上游的默认值是 history|bookmark|openpage|searches，其中 title 与 url 两个位是**关闭**的；
 * 两个位都关时匹配 URL 或标题任意一边即可命中。我们没有书签与标签页存储，
 * 因此默认只保留 HISTORY，语义等价于「访问过，且 URL 或标题命中」。
 */
export const searchBehavior = {
  HISTORY: 1,
  TITLE: 1 << 3,
  URL: 1 << 4,
} as const;

export type SearchBehavior = number;

/** 行内补全判定用的档位：要求从字符串开头匹配。 */
export const MATCH_BEGINNING = matchBehavior.Beginning;

const ASCII_WHITESPACE = /[ \t\n\r\f\v]+/;

function isAsciiLowerAlpha(char: string | undefined): boolean {
  return char !== undefined && char >= "a" && char <= "z";
}

/** 近似上游的 `c | 0x20`：把 ASCII 大写折成小写，非字母字符保持不变。 */
function asciiLower(char: string): string {
  return char >= "A" && char <= "Z" ? String.fromCharCode(char.charCodeAt(0) + 32) : char;
}

/**
 * 判断某个位置是否在词边界上。
 *
 * 上游的定义只认 ASCII：当前字符是小写字母时，前一个字符不是字母才算边界，于是
 * CamelCase（`FooBar` 的 `Bar` 处）算边界，而 `bar` 中间的 `a` 不算。非 ASCII 字符
 * 一律视为边界——中文标题里没有词边界可用，只能整串匹配。
 *
 * 与上游的差异：上游按 UTF-8 字节逐个扫描，这里按 UTF-16 码元。对 ASCII 与中文
 * （星平面外字符会被当成两个码元，各自都判定为边界）结果一致。
 */
export function isOnBoundary(text: string, index: number): boolean {
  if (index <= 0) return true;
  if (!isAsciiLowerAlpha(text[index])) return true;
  return !isAsciiLowerAlpha(asciiLower(text[index - 1] ?? ""));
}

/**
 * 把字符串折叠成可比较形式。
 *
 * 上游用 ICU 的完整大小写折叠；这里用 `toLowerCase`。两者对 ASCII 与中文一致，
 * 只对少数特殊字符有差别（例如 `ß` 折叠成 `ss`，转小写仍是 `ß`）。地址栏的实际输入
 * 场景里这个差别不影响可用性，因此接受，不做额外映射表。
 */
function fold(value: string): string {
  return value.toLowerCase();
}

/** `source` 是否以 `token` 开头，忽略大小写。 */
export function startsWithFolded(token: string, source: string): boolean {
  return fold(source).startsWith(fold(token));
}

/**
 * 在 `source` 中查找 `token`。
 *
 * `onlyBoundary` 为真时只接受落在词边界上的命中（对应上游的 `MATCH_BOUNDARY`），
 * 否则任意位置都算（`MATCH_ANYWHERE`）。
 */
export function findInString(token: string, source: string, onlyBoundary: boolean): boolean {
  // 上游断言 token 非空；调用方可能传进空白 token，这里按不命中处理而不是抛错。
  if (!token) return false;
  if (source.length < token.length) return false;

  const haystack = fold(source);
  const needle = fold(token);
  if (needle.length > haystack.length) return false;

  const first = needle[0];
  let index = haystack.indexOf(first);
  while (index !== -1) {
    if ((!onlyBoundary || isOnBoundary(source, index)) && haystack.startsWith(needle, index)) return true;
    index = haystack.indexOf(first, index + 1);
  }
  return false;
}

/**
 * 匹配前的地址规范化：去掉协议前缀并做百分号解码。
 *
 * 去掉协议是上游行为，用户不会把 `https://` 敲进地址栏；百分号解码则让
 * `%E4%B8%AD%E6%96%87` 这类地址能被直接搜到。`AnywhereUnmodified` 档位跳过这一步，
 * 它专门用于「原样匹配」的场景。
 */
export function fixupUrlForSearch(behavior: MatchBehavior, url: string): string {
  let value = url;
  if (behavior !== matchBehavior.AnywhereUnmodified) {
    if (value.startsWith("http://")) value = value.slice(7);
    else if (value.startsWith("https://")) value = value.slice(8);
    else if (value.startsWith("ftp://")) value = value.slice(6);
  }
  if (!value.includes("%")) return value;
  try {
    return decodeURIComponent(value);
  } catch {
    // 编码非法时保持原样：能命中就命中，不能命中也不该让整次查询失败。
    return value;
  }
}

function sliceUpTo(value: string, max: number): string {
  return value.length > max ? value.slice(0, max) : value;
}

export interface MatchQueryInput {
  /** 用户输入（已去掉协议前缀）。按 ASCII 空白切成多个词，逐个都必须命中。 */
  searchString: string;
  url: string;
  title: string;
  behavior: MatchBehavior;
  search?: SearchBehavior;
}

/**
 * 只做字符串层面的匹配判定，不看这条候选来自历史还是标签页。
 *
 * 渲染层要用同一套规则重新筛「上一轮结果里还有谁符合当前输入」，那里拿不到主进程的
 * 访问计数，也不该为了筛标签页去伪造一个计数，所以把来源过滤拆出去单独放在
 * `autocompleteMatch` 里。
 */
export function matchesQuery(input: MatchQueryInput): boolean {
  const behavior = input.behavior;
  const search = input.search ?? searchBehavior.HISTORY;

  const tokens = input.searchString.split(ASCII_WHITESPACE).filter(Boolean);
  if (tokens.length === 0) return false;

  const url = sliceUpTo(fixupUrlForSearch(behavior, input.url), MAX_CHARS_TO_SEARCH_THROUGH);
  const title = sliceUpTo(input.title, MAX_CHARS_TO_SEARCH_THROUGH);
  const searchInTitle = (search & searchBehavior.TITLE) !== 0;
  const searchInUrl = (search & searchBehavior.URL) !== 0;

  // 档位决定「命中」的严格程度：Boundary 要求词首，Beginning 要求开头，Anywhere 任意位置。
  const matches =
    behavior === matchBehavior.Beginning || behavior === matchBehavior.BeginningCaseSensitive
      ? (token: string, source: string) => (
        behavior === matchBehavior.BeginningCaseSensitive
          ? source.startsWith(token)
          : startsWithFolded(token, source)
      )
      : (token: string, source: string) => findInString(token, source, behavior === matchBehavior.Boundary);

  for (const token of tokens) {
    const hit = searchInTitle && searchInUrl
      ? (matches(token, title) && matches(token, url))
      : searchInTitle
        ? matches(token, title)
        : searchInUrl
          ? matches(token, url)
          : matches(token, url) || matches(token, title);
    if (!hit) return false;
  }
  return true;
}

export interface AutocompleteMatchInput extends MatchQueryInput {
  visitCount: number;
  /** 是否被手动输入访问过；上游对应 moz_places.typed。 */
  typed: boolean;
}

/**
 * 判定一条历史记录是否命中当前输入。
 *
 * 与上游 `AutocompleteMatch::invoke` 一致：先按搜索来源过滤（我们只有历史，
 * 于是等价于「访问次数大于 0」），再做字符串匹配。
 */
export function autocompleteMatch(input: AutocompleteMatchInput): boolean {
  const search = input.search ?? searchBehavior.HISTORY;

  // 上游在 union 语义下只要有任一来源命中就通过；我们没有书签/标签来源，
  // 于是「命中历史」等价于访问次数大于 0。
  if ((search & searchBehavior.HISTORY) !== 0 && input.visitCount <= 0) return false;

  // javascript: 地址不该被当作普通历史召回，除非用户输入本身就是 javascript:。
  if (
    input.behavior === matchBehavior.AnywhereUnmodified
    && input.url.startsWith("javascript:")
    && (search & searchBehavior.URL) === 0
    && !input.searchString.startsWith("javascript:")
  ) {
    return false;
  }

  return matchesQuery(input);
}

/**
 * 去掉输入里的协议前缀，移植自上游 `UrlbarUtils.stripURLPrefix` 与
 * `UrlbarTokenizer.REGEXP_PREFIX`。
 *
 * 匹配时用的是去前缀之后的字符串：用户不会把 `https://` 敲进地址栏，留着它会让
 * 「URL 以输入开头」这种判定永远不成立。两种例外必须保留原串——
 * 前缀后面跟空格（说明用户想搜这段文字），以及 `localhost:8888` 这类
 * 「看着像协议但没有授权部分」的写法。
 */
const PROTOCOLS_WITHOUT_AUTHORITY = ["about:", "data:", "file:", "javascript:", "view-source:"];
const URL_PREFIX = /^[a-z-]+:(?:\/){0,2}/i;

export function stripUrlPrefix(value: string): string {
  const match = URL_PREFIX.exec(value);
  if (!match) return value;
  const prefix = match[0];
  if (prefix.length < value.length && value[prefix.length] === " ") return value;
  if (prefix.endsWith(":") && !PROTOCOLS_WITHOUT_AUTHORITY.includes(prefix.toLowerCase())) return value;
  return value.slice(prefix.length);
}
