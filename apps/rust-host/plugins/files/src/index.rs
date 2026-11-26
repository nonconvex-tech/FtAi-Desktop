//! 常驻内存的搜索索引与模糊匹配。
//!
//! 匹配用 nucleo（旧版 app-server 的 fuzzyFileSearch 同款），查询是 fzf 语法：空格分隔多个词，
//! `^` 前缀、`'` 子串、`$` 后缀、`!` 取反，不区分大小写，按路径打分。打分在 rayon 线程池上并行，
//! 只给最终返回的前几条算命中位置。
//!
//! 布局紧凑：全部路径首尾相接存进一整块内存，条目只记偏移。一是省内存（百万条目时每条一个小字符串的开销可观）；
//! 二是建好后常驻的只有这几块大内存，不与遍历时的大量临时分配交错在同一批内存页上，临时分配释放后能整页还给系统。

use std::collections::HashSet;
use std::ops::Range;
use std::path::{Path, PathBuf};
use std::sync::atomic::AtomicBool;

use nucleo_matcher::pattern::{CaseMatching, Normalization, Pattern};
use nucleo_matcher::{Config, Matcher, Utf32Str};
use rayon::prelude::*;
use unicode_segmentation::UnicodeSegmentation;

use crate::walk;

/// 一个可搜索的条目。偏移都是 `u32`：建索引时超出范围的条目不收，见 [`Index::build`]。
struct Item {
    /// 路径在 [`Index::text`] 里的字节范围。
    start: u32,
    len: u32,
    /// 非 ASCII 路径参与匹配的字符在 [`Index::chars`] 里的范围；ASCII 路径直接按字节匹配，这两项为 0。
    chars_start: u32,
    chars_len: u32,
    root: u32,
    is_dir: bool,
}

impl Item {
    fn bytes(&self) -> Range<usize> {
        self.start as usize..(self.start + self.len) as usize
    }

    fn is_ascii(&self) -> bool {
        // 路径非空，非 ASCII 的至少有一个匹配字符
        self.chars_len == 0
    }
}

/// 一次遍历建出的索引，建好后只读。
pub struct Index {
    items: Vec<Item>,
    /// 全部路径首尾相接（相对所属根，`/` 分隔），返回结果时原样取出。
    text: String,
    /// 非 ASCII 路径交给 nucleo 匹配的字符：每个字素只取首个码点（nucleo 不能把字素当整体匹配，它自己也这样转换）。
    chars: Vec<char>,
    /// 遍历进过的目录，见 [`walk::Listing::directories`]。
    directories: HashSet<u64>,
    truncated: bool,
}

/// 一条命中。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Hit {
    /// 所属搜索根的下标。
    pub root: u32,
    /// 相对所属根的路径，`/` 分隔。
    pub path: String,
    pub is_dir: bool,
    pub score: u32,
    /// `path` 里命中的位置，按 UTF-16 码元计（界面按 JavaScript 字符串下标高亮），升序、不重复。
    /// 命中的字素占几个码元就列出几个，界面高亮时不会把代理对或组合字符拆开。
    pub indices: Vec<u32>,
}

impl Index {
    /// 遍历搜索根建索引；`cancel` 置位后尽快返回（结果不完整，由调用方丢弃）。
    pub fn build(roots: &[PathBuf], max_files: usize, cancel: &AtomicBool) -> Index {
        let listing = walk::list(roots, max_files, cancel);
        // 一次分配到位，不随追加反复扩容
        let text_len = listing.entries.iter().map(|entry| entry.path.len()).sum();
        let mut text = String::with_capacity(text_len);
        let mut chars = Vec::new();
        let mut items = Vec::with_capacity(listing.entries.len());
        let mut truncated = listing.truncated;
        for entry in &listing.entries {
            let char_count = if entry.path.is_ascii() {
                0
            } else {
                nucleo_matcher::chars::graphemes(&entry.path).count()
            };
            // 总长超出 u32 的部分不收、按截断处理：要百万条目平均每条上千字节才会发生
            let fits = |used: usize, more: usize| u32::try_from(used + more).is_ok();
            if !fits(text.len(), entry.path.len()) || !fits(chars.len(), char_count) {
                truncated = true;
                break;
            }
            items.push(Item {
                start: text.len() as u32,
                len: entry.path.len() as u32,
                chars_start: if char_count == 0 {
                    0
                } else {
                    chars.len() as u32
                },
                chars_len: char_count as u32,
                // 搜索根只有调用方给出的那几个，下标放得进 u32
                root: entry.root as u32,
                is_dir: entry.is_dir,
            });
            text.push_str(&entry.path);
            if char_count > 0 {
                chars.extend(nucleo_matcher::chars::graphemes(&entry.path));
            }
        }
        chars.shrink_to_fit();
        Index {
            items,
            text,
            chars,
            directories: listing.directories,
            truncated,
        }
    }

    /// 遍历时进过这个目录（调用方给出的根下的完整路径）。
    pub fn visited(&self, directory: &Path) -> bool {
        self.directories.contains(&walk::directory_key(directory))
    }

    /// 文件数达到上限，索引不完整。
    pub fn truncated(&self) -> bool {
        self.truncated
    }

    fn path(&self, item: &Item) -> &str {
        &self.text[item.bytes()]
    }

    /// 交给 nucleo 匹配的形式。
    fn haystack(&self, item: &Item) -> Utf32Str<'_> {
        if item.is_ascii() {
            Utf32Str::Ascii(&self.text.as_bytes()[item.bytes()])
        } else {
            let start = item.chars_start as usize;
            Utf32Str::Unicode(&self.chars[start..start + item.chars_len as usize])
        }
    }

    /// 模糊搜索，最多返回 `limit` 条：分数降序，同分按路径升序（按字节，同旧版）。查询为空白时没有结果。
    pub fn search(&self, query: &str, limit: usize) -> Vec<Hit> {
        if query.trim().is_empty() || limit == 0 {
            return Vec::new();
        }
        let pattern = Pattern::parse(query, CaseMatching::Ignore, Normalization::Smart);
        let config = Config::DEFAULT.match_paths();
        // Matcher 带可变的暂存区，不能跨线程共用：每个工作线程各建一个
        let mut scored: Vec<(u32, usize)> = self
            .items
            .par_iter()
            .enumerate()
            .map_init(
                || Matcher::new(config.clone()),
                |matcher, (index, item)| {
                    pattern
                        .score(self.haystack(item), matcher)
                        .map(|score| (score, index))
                },
            )
            .flatten()
            .collect();

        let top = limit.min(scored.len());
        if top == 0 {
            return Vec::new();
        }
        let order = |left: &(u32, usize), right: &(u32, usize)| {
            right.0.cmp(&left.0).then_with(|| {
                self.path(&self.items[left.1])
                    .cmp(self.path(&self.items[right.1]))
            })
        };
        // 只排前 top 条：先把它们挑到前面，再排序
        if top < scored.len() {
            scored.select_nth_unstable_by(top - 1, order);
        }
        scored.truncate(top);
        scored.sort_unstable_by(order);

        let mut matcher = Matcher::new(config);
        let mut positions = Vec::new();
        scored
            .into_iter()
            .map(|(score, index)| {
                let item = &self.items[index];
                let path = self.path(item);
                positions.clear();
                pattern.indices(self.haystack(item), &mut matcher, &mut positions);
                Hit {
                    root: item.root,
                    path: path.to_string(),
                    is_dir: item.is_dir,
                    score,
                    indices: utf16_positions(path, item.is_ascii(), &mut positions),
                }
            })
            .collect()
    }
}

/// 把 nucleo 给出的位置（可能乱序、重复）换成 `path` 里的 UTF-16 码元下标，升序、不重复。
/// ASCII 路径的位置就是下标；非 ASCII 路径的位置数的是字素，换成该字素在 `path` 里占的全部码元。
fn utf16_positions(path: &str, ascii: bool, positions: &mut Vec<u32>) -> Vec<u32> {
    positions.sort_unstable();
    positions.dedup();
    if ascii {
        return positions.clone();
    }
    let mut result = Vec::with_capacity(positions.len());
    let mut wanted = positions.iter().peekable();
    let mut offset = 0u32;
    // 与 nucleo 拆字素的方式一致（同一个 unicode-segmentation，扩展字素簇）
    for (index, grapheme) in path.graphemes(true).enumerate() {
        let Some(&&next) = wanted.peek() else {
            break;
        };
        let width = grapheme.encode_utf16().count() as u32;
        if next as usize == index {
            result.extend(offset..offset + width);
            wanted.next();
        }
        offset += width;
    }
    result
}

#[cfg(test)]
mod tests {
    use std::fs;

    use super::*;

    fn index_of(files: &[&str]) -> (tempfile::TempDir, Index) {
        let dir = tempfile::tempdir().expect("temp dir");
        for path in files {
            let target = dir.path().join(path);
            fs::create_dir_all(target.parent().expect("parent dir")).expect("create dir");
            fs::write(&target, "").expect("write file");
        }
        let index = Index::build(
            &[dir.path().to_path_buf()],
            walk::MAX_FILES,
            &AtomicBool::new(false),
        );
        (dir, index)
    }

    fn paths(hits: &[Hit]) -> Vec<&str> {
        hits.iter().map(|hit| hit.path.as_str()).collect()
    }

    #[test]
    fn finds_files_and_derived_directories() {
        let (_dir, index) = index_of(&["src/components/button.vue", "README.md"]);
        let hits = index.search("comp", 50);
        assert_eq!(
            paths(&hits),
            ["src/components", "src/components/button.vue"]
        );
        assert!(hits[0].is_dir);
        assert!(!hits[1].is_dir);
    }

    #[test]
    fn blank_queries_and_zero_limits_find_nothing() {
        let (_dir, index) = index_of(&["a.txt"]);
        assert!(index.search("   ", 50).is_empty());
        assert!(index.search("a", 0).is_empty());
        assert!(index.search("zzz", 50).is_empty());
    }

    #[test]
    fn ties_are_broken_by_path_and_results_are_limited() {
        let (_dir, index) = index_of(&["c/file.txt", "a/file.txt", "b/file.txt"]);
        let hits = index.search("'file.txt", 2);
        assert_eq!(paths(&hits), ["a/file.txt", "b/file.txt"]);
        assert_eq!(hits[0].score, hits[1].score);
    }

    #[test]
    fn supports_the_fzf_query_syntax() {
        let (_dir, index) =
            index_of(&["src/main.rs", "src/main.ts", "docs/main.md", "main_test.rs"]);
        assert_eq!(paths(&index.search("^src .rs$", 50)), ["src/main.rs"]);
        let hits = index.search("main !src", 50);
        let mut negated = paths(&hits);
        negated.sort_unstable();
        assert_eq!(negated, ["docs/main.md", "main_test.rs"]);
    }

    #[test]
    fn matching_ignores_case() {
        let (_dir, index) = index_of(&["Docs/ReadMe.MD"]);
        assert_eq!(paths(&index.search("readme", 50)), ["Docs/ReadMe.MD"]);
    }

    #[test]
    fn positions_are_counted_in_utf16_code_units() {
        let (_dir, index) = index_of(&["文档/报告.md", "🎉/party.txt"]);
        let report = index.search("报告", 50);
        assert_eq!(report[0].path, "文档/报告.md");
        assert_eq!(report[0].indices, [3, 4]);
        // 表情符号在 UTF-16 里占两个码元，其后的位置要多算一个；它本身命中时两个码元都列出
        let party = index.search("'party", 50);
        assert_eq!(party[0].path, "🎉/party.txt");
        assert_eq!(party[0].indices, [3, 4, 5, 6, 7]);
        assert_eq!(index.search("🎉", 50)[0].indices, [0, 1]);
    }

    #[test]
    fn decomposed_names_come_back_unchanged() {
        // NFD 形式（如 Finder 建的韩文名、带组合符的 é）的文件名：返回的路径与磁盘上一致，高亮覆盖整个字素
        let cafe = "cafe\u{301}.txt";
        let hangul = "\u{1112}\u{1161}\u{11ab}.md";
        let (_dir, index) = index_of(&[cafe, hangul]);
        let hits = index.search("'cafe", 50);
        assert_eq!(hits[0].path, cafe);
        assert_eq!(hits[0].indices, [0, 1, 2, 3, 4]);
        let hits = index.search("md", 50);
        assert_eq!(hits[0].path, hangul);
        assert_eq!(hits[0].indices, [4, 5]);
    }

    #[test]
    fn utf16_positions_sort_dedupe_and_widen_graphemes() {
        assert_eq!(utf16_positions("abc", true, &mut vec![2, 0, 2]), [0, 2]);
        assert_eq!(
            utf16_positions("a🎉e\u{301}b", false, &mut vec![3, 1, 2, 1]),
            [1, 2, 3, 4, 5]
        );
    }
}
