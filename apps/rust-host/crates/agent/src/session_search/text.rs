//! 正文的切分：写进索引的词、查询的词与片段的定位共用这一套规则，三处不一致就会搜得到却标不出，或反过来。
//!
//! FTS5 自带的 `unicode61` 把一串连续的汉字当成一个词，搜「茅台」找不到「贵州茅台」。这里先把每个 CJK 字符拆成单独的词，
//! 查询时再按相邻的位置拼回去（短语查询），效果等于子串匹配，又不需要分词词典；英文与数字保持整词，查询时按前缀匹配。
//! 换行两边不算相邻：上一段的末尾与下一段的开头不会拼成一个词。

use std::ops::Range;

/// 一次查询最多认几个关键词、每个最多多长（字符），多出的忽略：整段粘进来的长文字不能拼出巨大的查询。
const MAX_TERMS: usize = 8;
const MAX_TERM_CHARS: usize = 64;
/// 少于这么多个有效字符时不查正文：单个汉字、字母的倒排链太长，结果也没有意义。
const MIN_CONTENT_CHARS: usize = 2;
/// 片段在命中处前后各留多少个字符。
const SNIPPET_BEFORE: usize = 40;
const SNIPPET_AFTER: usize = 60;

/// 换行在索引里占一个词的位置，把两边隔开：FTS5 只数词的位置，光留空白两边仍算相邻。取私用区的字符，`unicode61` 把它
/// 当成词，而 [`words`] 不认它，正文与查询里都切不出来。
const LINE_BREAK: char = '\u{E000}';

/// 单独成词的字符：汉字、假名与谚文。
fn is_cjk(c: char) -> bool {
    matches!(c,
        '\u{3005}'..='\u{3007}'
        | '\u{3040}'..='\u{30FF}'
        | '\u{3400}'..='\u{4DBF}'
        | '\u{4E00}'..='\u{9FFF}'
        | '\u{AC00}'..='\u{D7AF}'
        | '\u{F900}'..='\u{FAFF}'
        | '\u{20000}'..='\u{3FFFF}')
}

/// 依次给出每个词在原文里的字节范围。
fn words(text: &str) -> impl Iterator<Item = Range<usize>> + '_ {
    let mut chars = text.char_indices().peekable();
    std::iter::from_fn(move || {
        let (start, first) = chars.find(|(_, c)| c.is_alphanumeric())?;
        let mut end = start + first.len_utf8();
        if !is_cjk(first) {
            while let Some((at, c)) = chars.next_if(|(_, c)| c.is_alphanumeric() && !is_cjk(*c)) {
                end = at + c.len_utf8();
            }
        }
        Some(start..end)
    })
}

/// 两个相继的词之间有没有换行。
fn breaks(text: &str, before: &Range<usize>, after: &Range<usize>) -> bool {
    text[before.end..after.start].contains('\n')
}

/// 写进索引的写法：各个词转成小写、以空格相隔（`贵州茅台Q3` → `贵 州 茅 台 q3`），隔着换行的再加一个 [`LINE_BREAK`]。
pub(super) fn normalize(text: &str) -> String {
    let mut out = String::with_capacity(text.len() * 4 / 3);
    let mut previous: Option<Range<usize>> = None;
    for range in words(text) {
        if let Some(previous) = previous.replace(range.clone()) {
            out.push(' ');
            if breaks(text, &previous, &range) {
                out.push(LINE_BREAK);
                out.push(' ');
            }
        }
        out.extend(text[range].chars().flat_map(char::to_lowercase));
    }
    out
}

/// 查询里的一个关键词。
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct Term {
    /// 用户写的，转成小写：标题按子串匹配它。
    raw: String,
    /// 切出的词；只有标点时为空，不参与正文匹配。
    words: Vec<String>,
    /// 最后一个词按前缀匹配（英文与数字）。
    prefix: bool,
}

impl Term {
    fn new(raw: &str) -> Term {
        let raw: String = raw.chars().take(MAX_TERM_CHARS).collect();
        let last = words(&raw)
            .last()
            .and_then(|range| raw[range].chars().next());
        Term {
            words: normalize(&raw)
                .split(' ')
                .filter(|word| !word.is_empty())
                .map(str::to_owned)
                .collect(),
            prefix: last.is_some_and(|c| !is_cjk(c)),
            raw: raw.to_lowercase(),
        }
    }

    /// FTS5 的查询式：位置相邻的短语。词里只有字母与数字，不会带进引号或运算符。
    pub(super) fn fts(&self) -> String {
        format!(
            "\"{}\"{}",
            self.words.join(" "),
            if self.prefix { " *" } else { "" }
        )
    }

    fn matches_at(&self, text: &str, found: &[Range<usize>]) -> bool {
        found.len() >= self.words.len()
            && self
                .words
                .iter()
                .zip(found)
                .enumerate()
                .all(|(index, (word, range))| {
                    if index > 0 && breaks(text, &found[index - 1], range) {
                        return false;
                    }
                    let mut chars = text[range.clone()].chars().flat_map(char::to_lowercase);
                    let same = word.chars().all(|c| chars.next() == Some(c));
                    same && ((self.prefix && index + 1 == self.words.len())
                        || chars.next().is_none())
                })
    }
}

/// 按空白拆开的关键词，要全部命中；重复的只留一个。
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct Query {
    terms: Vec<Term>,
}

impl Query {
    pub(super) fn parse(input: &str) -> Query {
        let mut terms: Vec<Term> = Vec::new();
        for raw in input.split_whitespace().take(MAX_TERMS) {
            let term = Term::new(raw);
            if !terms.contains(&term) {
                terms.push(term);
            }
        }
        Query { terms }
    }

    pub(super) fn is_empty(&self) -> bool {
        self.terms.is_empty()
    }

    /// 查正文用的关键词；有效字符太少时为空，这时只匹配标题。
    pub(super) fn content_terms(&self) -> Vec<&Term> {
        let chars: usize = self
            .terms
            .iter()
            .flat_map(|term| &term.words)
            .map(|word| word.chars().count())
            .sum();
        if chars < MIN_CONTENT_CHARS {
            return Vec::new();
        }
        self.terms
            .iter()
            .filter(|term| !term.words.is_empty())
            .collect()
    }

    /// 标题里有全部关键词。
    pub(super) fn in_title(&self, title: &Title) -> bool {
        self.terms.iter().all(|term| title.has(term))
    }
}

/// 转成小写的标题，逐个关键词核对时不重复转。
pub(super) struct Title(String);

impl Title {
    pub(super) fn new(title: &str) -> Title {
        Title(title.to_lowercase())
    }

    pub(super) fn has(&self, term: &Term) -> bool {
        self.0.contains(&term.raw)
    }
}

/// 围绕第一个命中处的片段：空白并成一个空格，截断的一侧加省略号。找不到命中处时从头取（`unicode61` 与这里对个别
/// 字符的归类不同，如带变音符号的字母）。
pub(super) fn snippet(text: &str, terms: &[&Term]) -> String {
    let found: Vec<Range<usize>> = words(text).collect();
    let hit = (0..found.len()).find(|at| {
        terms
            .iter()
            .any(|term| term.matches_at(text, &found[*at..]))
    });
    let at = hit.map_or(0, |at| found[at].start);
    let start = text[..at]
        .char_indices()
        .rev()
        .take(SNIPPET_BEFORE)
        .last()
        .map_or(at, |(index, _)| index);
    let end = text[at..]
        .char_indices()
        .nth(SNIPPET_AFTER)
        .map_or(text.len(), |(index, _)| at + index);
    let body = text[start..end]
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    format!(
        "{}{body}{}",
        if text[..start].trim().is_empty() {
            ""
        } else {
            "…"
        },
        if text[end..].trim().is_empty() {
            ""
        } else {
            "…"
        }
    )
}

/// 截到最多 `max` 个字节，不切开字符。
pub(super) fn truncate(text: &mut String, max: usize) {
    if text.len() > max {
        let end = (0..=max)
            .rev()
            .find(|at| text.is_char_boundary(*at))
            .unwrap_or(0);
        text.truncate(end);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fts(input: &str) -> Vec<String> {
        Query::parse(input)
            .content_terms()
            .into_iter()
            .map(Term::fts)
            .collect()
    }

    #[test]
    fn cjk_characters_become_separate_words_and_latin_words_stay_whole() {
        assert_eq!(normalize("贵州茅台Q3"), "贵 州 茅 台 q3");
        assert_eq!(
            normalize("\nDeepSeek-V4.1，好用！\n\n下一行\n"),
            "deepseek v4 1 好 用 \u{E000} 下 一 行"
        );
        assert_eq!(normalize("ひらがな 한글"), "ひ ら が な 한 글");
        assert_eq!(normalize("——！"), "");
    }

    #[test]
    fn keywords_become_phrases_and_only_latin_tails_match_by_prefix() {
        assert_eq!(fts("茅台"), [r#""茅 台""#]);
        assert_eq!(fts("Deep"), [r#""deep" *"#]);
        assert_eq!(fts("茅台Q3  营收"), [r#""茅 台 q3" *"#, r#""营 收""#]);
        assert_eq!(fts("gpt-4.1"), [r#""gpt 4 1" *"#]);
        // 引号与运算符不会带进查询式
        assert_eq!(fts(r#"a"OR NEAR("#), [r#""a or" *"#, r#""near" *"#]);
    }

    #[test]
    fn single_characters_and_punctuation_do_not_search_content() {
        assert!(fts("茅").is_empty());
        assert!(fts("a").is_empty());
        assert!(fts("++ ——").is_empty());
        assert_eq!(fts("茅 台").len(), 2);
        assert!(Query::parse("  ").is_empty());
    }

    #[test]
    fn long_input_is_bounded_and_repeated_keywords_collapse() {
        let input = (0..50)
            .map(|n| format!("w{n}"))
            .collect::<Vec<_>>()
            .join(" ");
        assert_eq!(fts(&input).len(), MAX_TERMS);
        assert_eq!(
            fts(&"字".repeat(5000)),
            [format!("\"{}\"", vec!["字"; MAX_TERM_CHARS].join(" "))]
        );
        assert_eq!(fts("茅台 茅台").len(), 1);
    }

    #[test]
    fn titles_need_every_keyword() {
        let title = Title::new("贵州茅台 Q3 营收");
        assert!(Query::parse("茅台 q3").in_title(&title));
        assert!(!Query::parse("茅台 净利").in_title(&title));
    }

    #[test]
    fn snippets_surround_the_first_hit_on_character_boundaries() {
        let text = format!(
            "{}贵州茅台的 Q3 营收{}",
            "前".repeat(200),
            "后🎉".repeat(200)
        );
        let query = Query::parse("茅台 q3");
        let snippet = snippet(&text, &query.content_terms());
        assert!(snippet.starts_with("…前") && snippet.ends_with('…'));
        assert!(snippet.contains("贵州茅台的 Q3 营收"));
        assert!(snippet.chars().count() <= SNIPPET_BEFORE + SNIPPET_AFTER + 2);
    }

    #[test]
    fn short_text_is_returned_whole_with_whitespace_collapsed() {
        let query = Query::parse("deep");
        assert_eq!(
            snippet("用  DeepSeek\n\n来写", &query.content_terms()),
            "用 DeepSeek 来写"
        );
        // 命中词的中间不算：按前缀匹配，不是子串
        assert_eq!(snippet("undeep", &query.content_terms()), "undeep");
    }

    #[test]
    fn snippets_skip_characters_that_only_meet_across_a_line_break() {
        let text = format!("{}茅\n台{}茅台", "前".repeat(80), "后".repeat(80));
        let query = Query::parse("茅台");
        assert!(snippet(&text, &query.content_terms()).ends_with("后茅台"));
    }

    #[test]
    fn truncation_keeps_whole_characters() {
        let mut text = "茅台酒".to_owned();
        truncate(&mut text, 7);
        assert_eq!(text, "茅台");
    }
}
