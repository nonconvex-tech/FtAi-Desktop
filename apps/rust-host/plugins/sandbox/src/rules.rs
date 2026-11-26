//! 命令前缀规则：`$FTAI_HOME/rules/*.rules` 的解析与匹配（照 0.12 的 rules.ts），格式与旧版（Rust `execpolicy`）相同，
//! 新旧版本共用这些文件。
//!
//! 文件是 Starlark，这里只实现旧版桌面端实际用到的子集：`prefix_rule(...)` 调用，参数为字符串与字符串列表，支持注释、
//! 换行与尾随逗号。`network_rule`、`host_executable` 以及变量、f-string 等其余写法都按语法错误处理——与旧版一样，任何
//! 一个文件有错时整份规则都不生效（见 rule_store.rs）。
//!
//! 匹配同旧版：
//! - 规则按 token 精确匹配命令的前缀，区分大小写；`pattern` 里的列表是这个位置的备选，第一个位置的备选展开成多条规则；
//! - 命令的程序名是绝对路径、按原样没有命中时，按文件名再找一次（Windows 上忽略大小写并去掉 `.exe` 等后缀）；
//! - 同一命令命中多条规则时取最严的决定：forbidden > prompt > allow。

use std::collections::HashMap;

use crate::shell_words::shlex_split;

/// 规则的决定，从宽到严（`Ord` 即严格程度）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum Decision {
    Allow,
    Prompt,
    Forbidden,
}

/// 一条前缀规则。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PrefixRule {
    /// 程序名（第一个 token）。
    pub program: String,
    /// 其后每个位置可接受的 token。
    pub rest: Vec<Vec<String>>,
    pub decision: Decision,
    /// 规则作者写的理由，用在拒绝说明与审批理由里。
    pub justification: Option<String>,
}

/// 规则文件的语法错误，带文件名与行号（`<文件>:<行>: <说明>`）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RuleSyntaxError(pub String);

impl std::fmt::Display for RuleSyntaxError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}

impl std::error::Error for RuleSyntaxError {}

/// 匹配用的平台：决定程序名按哪种路径规则取文件名。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Platform {
    Posix,
    Windows,
}

impl Platform {
    /// 宿主所在的平台。
    pub fn current() -> Platform {
        if cfg!(windows) {
            Platform::Windows
        } else {
            Platform::Posix
        }
    }

    /// Node 的 `path.isAbsolute`：Windows 上 `/`、`\` 开头或 `X:` 加分隔符开头。
    fn is_absolute(self, path: &str) -> bool {
        match self {
            Platform::Posix => path.starts_with('/'),
            Platform::Windows => {
                path.starts_with(['/', '\\'])
                    || matches!(path.as_bytes(), [drive, b':', b'/' | b'\\', ..] if drive.is_ascii_alphabetic())
            }
        }
    }

    fn basename(self, path: &str) -> &str {
        let separators: &[char] = match self {
            Platform::Posix => &['/'],
            Platform::Windows => &['/', '\\'],
        };
        let trimmed = path.trim_end_matches(separators);
        trimmed.rsplit(separators).next().unwrap_or(trimmed)
    }
}

/// 绝对路径程序名的查找键：文件名；Windows 上转小写并去掉可执行后缀（同旧版 `executable_name.rs`）。不是绝对路径时为
/// None。
fn executable_key(program: &str, platform: Platform) -> Option<String> {
    if !platform.is_absolute(program) {
        return None;
    }
    let name = platform.basename(program);
    if platform == Platform::Posix {
        return Some(name.to_owned());
    }
    let lower = name.to_lowercase();
    let stem = [".exe", ".cmd", ".bat", ".com"]
        .into_iter()
        .find_map(|suffix| lower.strip_suffix(suffix));
    Some(stem.unwrap_or(&lower).to_owned())
}

/// 一组规则，按程序名索引。
#[derive(Debug, Clone)]
pub struct RuleSet {
    rules: Vec<PrefixRule>,
    by_program: HashMap<String, Vec<usize>>,
    platform: Platform,
}

impl Default for RuleSet {
    fn default() -> RuleSet {
        RuleSet::new(Vec::new(), Platform::current())
    }
}

impl RuleSet {
    pub fn new(rules: Vec<PrefixRule>, platform: Platform) -> RuleSet {
        let mut by_program: HashMap<String, Vec<usize>> = HashMap::new();
        for (index, rule) in rules.iter().enumerate() {
            by_program
                .entry(rule.program.clone())
                .or_default()
                .push(index);
        }
        RuleSet {
            rules,
            by_program,
            platform,
        }
    }

    pub fn rules(&self) -> &[PrefixRule] {
        &self.rules
    }

    /// 命中这一段命令（参数列表）的全部规则。
    pub fn matching(&self, argv: &[String]) -> Vec<&PrefixRule> {
        let Some((program, args)) = argv.split_first() else {
            return Vec::new();
        };
        let exact = self.matching_program(program, args);
        if !exact.is_empty() {
            return exact;
        }
        executable_key(program, self.platform)
            .map(|key| self.matching_program(&key, args))
            .unwrap_or_default()
    }

    fn matching_program(&self, program: &str, args: &[String]) -> Vec<&PrefixRule> {
        self.by_program
            .get(program)
            .into_iter()
            .flatten()
            .map(|&index| &self.rules[index])
            .filter(|rule| {
                args.len() >= rule.rest.len()
                    && rule
                        .rest
                        .iter()
                        .zip(args)
                        .all(|(alternatives, arg)| alternatives.contains(arg))
            })
            .collect()
    }
}

/// 「始终允许」写入规则文件的那一行，与旧版逐字相同：每个 token 按 JSON 字符串编码。
pub fn format_allow_rule(prefix: &[String]) -> String {
    let tokens: Vec<String> = prefix
        .iter()
        .map(|token| serde_json::to_string(token).expect("strings serialize"))
        .collect();
    format!(
        "prefix_rule(pattern=[{}], decision=\"allow\")",
        tokens.join(", ")
    )
}

// ── 解析 ──────────────────────────────────────────────────────────────────────

#[derive(Debug, Clone)]
enum Value {
    Str(String),
    List(Vec<Value>),
}

#[derive(Debug, Clone, PartialEq)]
enum TokenKind {
    Ident(String),
    Str(String),
    Punct(char),
}

#[derive(Debug, Clone)]
struct Token {
    kind: TokenKind,
    line: usize,
}

/// `prefix_rule` 的参数，按位置传参时的顺序与旧版一致。
const PREFIX_RULE_PARAMS: [&str; 5] =
    ["pattern", "decision", "match", "not_match", "justification"];

fn syntax_error(file: &str, line: usize, message: &str) -> RuleSyntaxError {
    RuleSyntaxError(format!("{file}:{line}: {message}"))
}

/// 简单转义（同 Starlark）。
fn simple_escape(c: char) -> Option<char> {
    Some(match c {
        '\\' => '\\',
        '\'' => '\'',
        '"' => '"',
        'n' => '\n',
        'r' => '\r',
        't' => '\t',
        'a' => '\x07',
        'b' => '\x08',
        'f' => '\x0c',
        'v' => '\x0b',
        '0' => '\0',
        _ => return None,
    })
}

/// 十六进制转义的位数。
fn hex_escape_len(c: char) -> Option<usize> {
    match c {
        'x' => Some(2),
        'u' => Some(4),
        'U' => Some(8),
        _ => None,
    }
}

/// 读一个字符串字面量，`start` 指向开头的引号。返回内容、结束位置与跨过的行数（反斜杠续行）。
fn lex_string(
    source: &[char],
    start: usize,
    file: &str,
    line: usize,
) -> Result<(String, usize, usize), RuleSyntaxError> {
    let quote = source[start];
    if source.get(start + 1) == Some(&quote) && source.get(start + 2) == Some(&quote) {
        return Err(syntax_error(
            file,
            line,
            "triple-quoted strings are not supported",
        ));
    }
    let mut text = String::new();
    let mut lines = 0;
    let mut i = start + 1;
    loop {
        let ch = match source.get(i) {
            None | Some('\n') => return Err(syntax_error(file, line, "unterminated string")),
            Some(&ch) => ch,
        };
        i += 1;
        if ch == quote {
            return Ok((text, i, lines));
        }
        if ch != '\\' {
            text.push(ch);
            continue;
        }
        let escape = source.get(i).copied().unwrap_or_default();
        i += 1;
        if escape == '\n' {
            lines += 1;
        } else if let Some(unescaped) = simple_escape(escape) {
            text.push(unescaped);
        } else if let Some(length) = hex_escape_len(escape) {
            let digits: String = source.iter().skip(i).take(length).collect();
            let code_point = (digits.chars().count() == length
                && digits.chars().all(|c| c.is_ascii_hexdigit()))
            .then(|| u32::from_str_radix(&digits, 16).ok())
            .flatten()
            .and_then(char::from_u32);
            let Some(code_point) = code_point else {
                return Err(syntax_error(
                    file,
                    line,
                    &format!("invalid \\{escape} escape"),
                ));
            };
            text.push(code_point);
            i += length;
        } else {
            return Err(syntax_error(
                file,
                line,
                &format!("invalid escape \\{escape}"),
            ));
        }
    }
}

fn tokenize(source: &str, file: &str) -> Result<Vec<Token>, RuleSyntaxError> {
    let source: Vec<char> = source.chars().collect();
    let mut tokens = Vec::new();
    let mut line = 1;
    let mut i = 0;
    while let Some(&c) = source.get(i) {
        match c {
            '\n' => {
                line += 1;
                i += 1;
            }
            ' ' | '\t' | '\r' => i += 1,
            '#' => {
                while source.get(i).is_some_and(|&c| c != '\n') {
                    i += 1;
                }
            }
            '(' | ')' | '[' | ']' | ',' | '=' | ';' => {
                tokens.push(Token {
                    kind: TokenKind::Punct(c),
                    line,
                });
                i += 1;
            }
            c if c.is_ascii_alphabetic() || c == '_' => {
                let start = i;
                while source
                    .get(i)
                    .is_some_and(|&c| c.is_ascii_alphanumeric() || c == '_')
                {
                    i += 1;
                }
                tokens.push(Token {
                    kind: TokenKind::Ident(source[start..i].iter().collect()),
                    line,
                });
            }
            '"' | '\'' => {
                let (text, end, lines) = lex_string(&source, i, file, line)?;
                tokens.push(Token {
                    kind: TokenKind::Str(text),
                    line,
                });
                line += lines;
                i = end;
            }
            _ => {
                return Err(syntax_error(
                    file,
                    line,
                    &format!("unexpected character {}", serde_json::json!(c.to_string())),
                ));
            }
        }
    }
    Ok(tokens)
}

/// 递归下降解析：语句只有 `prefix_rule(...)`，值只有字符串与列表。
struct Parser<'a> {
    tokens: Vec<Token>,
    pos: usize,
    file: &'a str,
}

impl Parser<'_> {
    /// 在当前 token（读完时在最后一行）处报错。
    fn fail(&self, message: &str) -> RuleSyntaxError {
        let line = self
            .tokens
            .get(self.pos)
            .or(self.tokens.last())
            .map_or(1, |token| token.line);
        syntax_error(self.file, line, message)
    }

    fn done(&self) -> bool {
        self.pos >= self.tokens.len()
    }

    fn peek(&self, offset: usize) -> Option<&Token> {
        self.tokens.get(self.pos + offset)
    }

    /// 当前 token 是这个标点时吃掉它。
    fn accept(&mut self, punct: char) -> bool {
        if self
            .peek(0)
            .is_some_and(|token| token.kind == TokenKind::Punct(punct))
        {
            self.pos += 1;
            return true;
        }
        false
    }

    fn expect(&mut self, punct: char) -> Result<(), RuleSyntaxError> {
        if self.accept(punct) {
            Ok(())
        } else {
            Err(self.fail(&format!("expected \"{punct}\"")))
        }
    }

    fn ident(&mut self) -> Result<(String, usize), RuleSyntaxError> {
        match self.peek(0) {
            Some(Token {
                kind: TokenKind::Ident(name),
                line,
            }) => {
                let ident = (name.clone(), *line);
                self.pos += 1;
                Ok(ident)
            }
            _ => Err(self.fail("expected a prefix_rule(...) call")),
        }
    }

    fn value(&mut self) -> Result<Value, RuleSyntaxError> {
        if let Some(Token {
            kind: TokenKind::Str(text),
            ..
        }) = self.peek(0)
        {
            let text = text.clone();
            self.pos += 1;
            return Ok(Value::Str(text));
        }
        self.expect('[')?;
        let mut items = Vec::new();
        while !self.accept(']') {
            items.push(self.value()?);
            if !self.accept(',') {
                self.expect(']')?;
                break;
            }
        }
        Ok(Value::List(items))
    }

    /// `prefix_rule` 的参数表：位置参数在前，关键字参数在后，不能重复。
    fn arguments(&mut self) -> Result<HashMap<&'static str, Value>, RuleSyntaxError> {
        let mut args: HashMap<&'static str, Value> = HashMap::new();
        let mut positional = 0;
        self.expect('(')?;
        while !self.accept(')') {
            let keyword = match (self.peek(0), self.peek(1)) {
                (
                    Some(Token {
                        kind: TokenKind::Ident(name),
                        ..
                    }),
                    Some(Token {
                        kind: TokenKind::Punct('='),
                        ..
                    }),
                ) => Some(name.clone()),
                _ => None,
            };
            let name = match keyword {
                Some(keyword) => {
                    let Some(name) = PREFIX_RULE_PARAMS
                        .into_iter()
                        .find(|param| *param == keyword)
                    else {
                        return Err(
                            self.fail(&format!("unknown prefix_rule argument \"{keyword}\""))
                        );
                    };
                    self.pos += 2;
                    name
                }
                None => {
                    if args.len() > positional {
                        return Err(self.fail("positional argument follows keyword argument"));
                    }
                    let Some(name) = PREFIX_RULE_PARAMS.get(positional).copied() else {
                        return Err(self.fail("too many arguments to prefix_rule"));
                    };
                    positional += 1;
                    name
                }
            };
            if args.contains_key(name) {
                return Err(self.fail(&format!("duplicate prefix_rule argument \"{name}\"")));
            }
            let value = self.value()?;
            args.insert(name, value);
            if !self.accept(',') {
                self.expect(')')?;
                break;
            }
        }
        Ok(args)
    }
}

/// 解析一个规则文件，返回文件里的规则（按出现顺序）。语法错误、不支持的写法、参数不合法或 `match` / `not_match` 示例
/// 不成立时报错。
pub fn parse_rules(source: &str, file: &str) -> Result<Vec<PrefixRule>, RuleSyntaxError> {
    let mut parser = Parser {
        tokens: tokenize(source, file)?,
        pos: 0,
        file,
    };
    let mut rules = Vec::new();
    while !parser.done() {
        if parser.accept(';') {
            continue;
        }
        let (head, line) = parser.ident()?;
        if head != "prefix_rule" {
            return Err(parser.fail(&format!(
                "unsupported statement \"{head}\"; only prefix_rule is supported"
            )));
        }
        let args = parser.arguments()?;
        rules.extend(build_prefix_rule(&args, |message| {
            syntax_error(file, line, message)
        })?);
    }
    Ok(rules)
}

/// 把一次 `prefix_rule(...)` 调用的参数换成规则，并核对它带的示例。
fn build_prefix_rule(
    args: &HashMap<&'static str, Value>,
    fail: impl Fn(&str) -> RuleSyntaxError,
) -> Result<Vec<PrefixRule>, RuleSyntaxError> {
    let pattern = match args.get("pattern") {
        None => return Err(fail("prefix_rule requires a pattern")),
        Some(Value::List(pattern)) if !pattern.is_empty() => pattern,
        Some(_) => return Err(fail("pattern must be a non-empty list")),
    };
    let mut tokens: Vec<Vec<String>> = Vec::new();
    for element in pattern {
        tokens.push(match element {
            Value::Str(token) => vec![token.clone()],
            Value::List(alternatives) if alternatives.is_empty() => {
                return Err(fail("pattern alternatives cannot be empty"));
            }
            Value::List(alternatives) => alternatives
                .iter()
                .map(|item| match item {
                    Value::Str(token) => Ok(token.clone()),
                    Value::List(_) => Err(fail("pattern alternatives must be strings")),
                })
                .collect::<Result<_, _>>()?,
        });
    }

    let decision = match args.get("decision") {
        None => Decision::Allow,
        Some(Value::Str(text)) if text == "allow" => Decision::Allow,
        Some(Value::Str(text)) if text == "prompt" => Decision::Prompt,
        Some(Value::Str(text)) if text == "forbidden" => Decision::Forbidden,
        Some(_) => {
            return Err(fail(
                "decision must be \"allow\", \"prompt\" or \"forbidden\"",
            ));
        }
    };

    let justification = match args.get("justification") {
        None => None,
        Some(Value::Str(text)) if !text.trim().is_empty() => Some(text.clone()),
        Some(_) => return Err(fail("justification cannot be empty")),
    };

    let mut tokens = tokens.into_iter();
    let first = tokens.next().unwrap_or_default();
    let rest: Vec<Vec<String>> = tokens.collect();
    let rules: Vec<PrefixRule> = first
        .into_iter()
        .map(|program| PrefixRule {
            program,
            rest: rest.clone(),
            decision,
            justification: justification.clone(),
        })
        .collect();

    // 示例只对照这一次调用产生的规则，同旧版
    let own = RuleSet::new(rules.clone(), Platform::current());
    for example in examples(args.get("not_match"), &fail)? {
        if !own.matching(&example).is_empty() {
            return Err(fail(&format!(
                "not_match example matched the rule: {}",
                example.join(" ")
            )));
        }
    }
    for example in examples(args.get("match"), &fail)? {
        if own.matching(&example).is_empty() {
            return Err(fail(&format!(
                "match example did not match the rule: {}",
                example.join(" ")
            )));
        }
    }
    Ok(rules)
}

/// `match` / `not_match` 的示例：字符串按 shlex 拆词，或直接给出参数列表。
fn examples(
    value: Option<&Value>,
    fail: &impl Fn(&str) -> RuleSyntaxError,
) -> Result<Vec<Vec<String>>, RuleSyntaxError> {
    let examples = match value {
        None => return Ok(Vec::new()),
        Some(Value::List(examples)) => examples,
        Some(Value::Str(_)) => return Err(fail("examples must be a list")),
    };
    examples
        .iter()
        .map(|example| {
            let words = match example {
                Value::Str(text) => shlex_split(text)
                    .ok_or_else(|| fail("example string has invalid shell syntax"))?,
                Value::List(items) => items
                    .iter()
                    .map(|item| match item {
                        Value::Str(token) => Ok(token.clone()),
                        Value::List(_) => Err(fail("example tokens must be strings")),
                    })
                    .collect::<Result<_, _>>()?,
            };
            if words.is_empty() {
                return Err(fail("example cannot be empty"));
            }
            Ok(words)
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    // 用例移植自 0.12 的 rules.test.ts（旧版 execpolicy/tests/basic.rs），规则文本与期望相同

    fn words(list: &[&str]) -> Vec<String> {
        list.iter().map(|word| (*word).to_owned()).collect()
    }

    fn rule_set(source: &str, platform: Platform) -> RuleSet {
        RuleSet::new(parse_rules(source, "test.rules").unwrap(), platform)
    }

    fn decision_of(rules: &RuleSet, argv: &[&str]) -> Option<Decision> {
        rules
            .matching(&words(argv))
            .into_iter()
            .map(|rule| rule.decision)
            .max()
    }

    #[test]
    fn default_decision_is_allow_and_matches_token_prefixes() {
        let rules = rule_set(
            "\nprefix_rule(\n    pattern = [\"git\", \"status\"],\n)\n",
            Platform::Posix,
        );
        assert_eq!(
            decision_of(&rules, &["git", "status"]),
            Some(Decision::Allow)
        );
        assert_eq!(
            decision_of(&rules, &["git", "status", "--short"]),
            Some(Decision::Allow)
        );
        assert_eq!(decision_of(&rules, &["git"]), None);
        assert_eq!(decision_of(&rules, &["git", "Status"]), None);
    }

    #[test]
    fn justification_comes_with_the_rule() {
        let rules = rule_set(
            "prefix_rule(pattern = [\"rm\"], decision = \"forbidden\", justification = \"destructive command\")",
            Platform::Posix,
        );
        assert_eq!(
            rules.matching(&words(&["rm", "-rf", "/some/important/folder"])),
            vec![&PrefixRule {
                program: "rm".into(),
                rest: Vec::new(),
                decision: Decision::Forbidden,
                justification: Some("destructive command".into()),
            }]
        );
        let error = parse_rules(
            "prefix_rule(pattern = [\"ls\"], decision = \"prompt\", justification = \"   \")",
            "test.rules",
        )
        .unwrap_err();
        assert!(error.0.contains("justification cannot be empty"));
    }

    #[test]
    fn first_position_alternatives_expand() {
        let shells = rule_set(
            "prefix_rule(pattern = [[\"bash\", \"sh\"], [\"-c\", \"-l\"]])",
            Platform::Posix,
        );
        let programs: Vec<&str> = shells
            .rules()
            .iter()
            .map(|rule| rule.program.as_str())
            .collect();
        assert_eq!(programs, ["bash", "sh"]);
        assert_eq!(
            decision_of(&shells, &["bash", "-c", "echo", "hi"]),
            Some(Decision::Allow)
        );
        assert_eq!(
            decision_of(&shells, &["sh", "-l", "echo", "hi"]),
            Some(Decision::Allow)
        );

        let npm = rule_set(
            "prefix_rule(pattern = [\"npm\", [\"i\", \"install\"], [\"--legacy-peer-deps\", \"--no-save\"]])",
            Platform::Posix,
        );
        assert_eq!(npm.rules().len(), 1);
        assert_eq!(
            decision_of(&npm, &["npm", "i", "--legacy-peer-deps"]),
            Some(Decision::Allow)
        );
        assert_eq!(
            decision_of(&npm, &["npm", "install", "--no-save", "leftpad"]),
            Some(Decision::Allow)
        );
        assert_eq!(decision_of(&npm, &["npm", "install", "leftpad"]), None);
    }

    #[test]
    fn examples_must_hold() {
        let rules = rule_set(
            r#"
prefix_rule(
    pattern = ["git", "status"],
    match = [["git", "status"], "git status"],
    not_match = [
        ["git", "--config", "color.status=always", "status"],
        "git --config color.status=always status",
    ],
)
"#,
            Platform::Posix,
        );
        assert_eq!(
            decision_of(
                &rules,
                &["git", "--config", "color.status=always", "status"]
            ),
            None
        );
        let error = parse_rules(
            "prefix_rule(pattern = [\"git\", \"status\"], match = [\"git log\"])",
            "test.rules",
        )
        .unwrap_err();
        assert!(error.0.contains("match example did not match"));
        let error = parse_rules(
            "prefix_rule(pattern = [\"git\"], not_match = [\"git log\"])",
            "test.rules",
        )
        .unwrap_err();
        assert!(error.0.contains("not_match example matched"));
    }

    #[test]
    fn strictest_decision_wins() {
        let rules = rule_set(
            "prefix_rule(pattern = [\"git\"], decision = \"prompt\")\nprefix_rule(pattern = [\"git\", \"commit\"], decision = \"forbidden\")\n",
            Platform::Posix,
        );
        assert_eq!(
            decision_of(&rules, &["git", "commit", "-m", "hi"]),
            Some(Decision::Forbidden)
        );
        assert_eq!(
            decision_of(&rules, &["git", "status"]),
            Some(Decision::Prompt)
        );
    }

    #[test]
    fn absolute_programs_fall_back_to_the_file_name() {
        let rules = rule_set(
            "prefix_rule(pattern = [\"git\", \"status\"])",
            Platform::Posix,
        );
        assert_eq!(
            decision_of(&rules, &["/usr/bin/git", "status"]),
            Some(Decision::Allow)
        );
        assert_eq!(decision_of(&rules, &["bin/git", "status"]), None);
        let windows = rule_set(
            "prefix_rule(pattern = [\"git\", \"status\"])",
            Platform::Windows,
        );
        assert_eq!(
            decision_of(
                &windows,
                &["C:\\Program Files\\Git\\bin\\GIT.EXE", "status"]
            ),
            Some(Decision::Allow)
        );
    }

    #[test]
    fn positional_arguments_and_the_written_format_round_trip() {
        assert_eq!(
            rule_set("prefix_rule([\"ls\"], \"prompt\")", Platform::Posix).rules()[0].decision,
            Decision::Prompt
        );
        let line = format_allow_rule(&words(&[
            "echo",
            "Hello, world!",
            "quote\"back\\slash",
            "中文",
        ]));
        assert_eq!(
            line,
            r#"prefix_rule(pattern=["echo", "Hello, world!", "quote\"back\\slash", "中文"], decision="allow")"#
        );
        assert_eq!(
            rule_set(&line, Platform::Posix).rules()[0],
            PrefixRule {
                program: "echo".into(),
                rest: vec![
                    words(&["Hello, world!"]),
                    words(&["quote\"back\\slash"]),
                    words(&["中文"])
                ],
                decision: Decision::Allow,
                justification: None,
            }
        );
    }

    #[test]
    fn string_escapes_and_single_quotes() {
        let rules = rule_set(
            r#"prefix_rule(pattern=['a\tb', "\u4e2d\x41"])"#,
            Platform::Posix,
        );
        assert_eq!(rules.rules()[0].program, "a\tb");
        assert_eq!(rules.rules()[0].rest, vec![words(&["中A"])]);
    }

    #[test]
    fn everything_else_is_a_syntax_error_with_file_and_line() {
        for source in [
            r#"network_rule(host="example.com", protocol="https", decision="allow")"#,
            r#"host_executable(name="git", paths=["/usr/bin/git"])"#,
            r#"x = ["git"]"#,
            r#"prefix_rule(pattern=["git"], unknown="x")"#,
            r#"prefix_rule(pattern=["git"], decision="deny")"#,
            r#"prefix_rule(pattern=[])"#,
            r#"prefix_rule(pattern=[[]])"#,
            r#"prefix_rule(pattern=["git", [1]])"#,
            r#"prefix_rule(decision="allow")"#,
            r#"prefix_rule(pattern=["git"], pattern=["ls"])"#,
            r#"prefix_rule(pattern=["git"]"#,
            r#"prefix_rule(pattern=f"git")"#,
            r#"prefix_rule(pattern=["""git"""])"#,
            r#"prefix_rule(pattern=["a\qb"])"#,
        ] {
            assert!(
                parse_rules(&format!("# comment\n{source}"), "bad.rules").is_err(),
                "{source}"
            );
        }
        let error = parse_rules("\n\nnetwork_rule()", "bad.rules").unwrap_err();
        assert!(error.0.starts_with("bad.rules:3: "), "{error}");
    }
}
