//! 命令文本的拆分，供命令规则与危险命令判断使用（照 0.12 的 shell-words.ts）。
//!
//! - [`plain_commands`]：只拆「纯命令」——普通词与引号，命令之间只用 `&& || ; |` 或换行连接。含重定向、变量与命令替换、
//!   子 shell、后台执行、变量赋值前缀、注释等的整条不拆，返回 None：调用方对它不套规则、不判危险（同旧版）。否则 allow
//!   规则会顺带放行 `> 任意路径` 之类的副作用，而命中 allow 的命令是在沙箱外执行的。这里宁可拆不开，也不能拆错。
//! - [`shlex_split`]：POSIX shlex 的按词拆分（与旧版用的 Rust shlex crate 一致），用于规则文件里的 `match` / `not_match`
//!   示例与 Windows 危险命令判断。

/// 命令文本的语法：bash 工具与 pwsh 工具。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ShellDialect {
    Bash,
    Pwsh,
}

impl ShellDialect {
    /// 不加引号时不能出现的字符。bash 里它们引入重定向、展开、子 shell、转义、条件测试或复合命令；PowerShell 里另有
    /// 反引号转义、`@` 数组与 splat、`,` 数组、`[]` 类型字面量，而 `\` 只是路径分隔符。
    fn unquoted_reject(self) -> &'static str {
        match self {
            ShellDialect::Bash => "$`\\()<>{}[]!",
            ShellDialect::Pwsh => "$`()<>{}[]@,",
        }
    }

    /// 双引号里不能出现的字符：bash 的展开与转义、PowerShell 的展开与反引号转义。
    fn double_quoted_reject(self) -> &'static str {
        match self {
            ShellDialect::Bash => "$`\\",
            ShellDialect::Pwsh => "$`",
        }
    }
}

/// 连接两条命令的操作符；换行等同 `;`。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Operator {
    And,
    Or,
    Semicolon,
    Pipe,
    Newline,
}

enum Token {
    Word { word: String, assignment: bool },
    Operator(Operator),
}

/// 变量赋值前缀（`FOO=bar cmd`）：以标识符加 `=` 开头。
pub(crate) fn is_assignment(text: &str) -> bool {
    let Some((name, _)) = text.split_once('=') else {
        return false;
    };
    let mut chars = name.chars();
    chars
        .next()
        .is_some_and(|first| first.is_ascii_alphabetic() || first == '_')
        && chars.all(|c| c.is_ascii_alphanumeric() || c == '_')
}

/// 从 `start` 起读一个词，相邻的引号段与普通段拼成一个词（`-g"*.py"` → `-g*.py`）。返回词、结束位置与词首是否是变量
/// 赋值；遇到不支持的写法时为 None。
fn lex_word(script: &[char], start: usize, dialect: ShellDialect) -> Option<(String, usize, bool)> {
    let mut word = String::new();
    // 第一个引号之前的部分：只有它决定是不是变量赋值（`'FOO=bar'` 不是，`FOO="bar"` 是）
    let mut unquoted: Option<String> = None;
    let mut i = start;
    while let Some(&c) = script.get(i) {
        if " \t\r\n;&|".contains(c) {
            break;
        }
        if c == '\'' || c == '"' {
            let close = i + 1 + script[i + 1..].iter().position(|&ch| ch == c)?;
            let content: String = script[i + 1..close].iter().collect();
            if c == '"'
                && content
                    .chars()
                    .any(|ch| dialect.double_quoted_reject().contains(ch))
            {
                return None;
            }
            // PowerShell 里引号内连写两个引号表示一个字面引号（'it''s'），bash 里是两段拼接，两边含义不同，不拆
            if dialect == ShellDialect::Pwsh && script.get(close + 1) == Some(&c) {
                return None;
            }
            unquoted.get_or_insert_with(|| word.clone());
            word.push_str(&content);
            i = close + 1;
            continue;
        }
        if dialect.unquoted_reject().contains(c) {
            return None;
        }
        word.push(c);
        i += 1;
    }
    // PowerShell 的停止解析符号之后的内容原样交给命令，不按词理解
    if dialect == ShellDialect::Pwsh && word == "--%" {
        return None;
    }
    let assignment =
        dialect == ShellDialect::Bash && is_assignment(unquoted.as_deref().unwrap_or(&word));
    Some((word, i, assignment))
}

/// 词法分析：词与操作符。拆不开时为 None。
fn tokenize(script: &[char], dialect: ShellDialect) -> Option<Vec<Token>> {
    let mut tokens = Vec::new();
    let mut i = 0;
    while let Some(&c) = script.get(i) {
        match c {
            ' ' | '\t' | '\r' => i += 1,
            '\n' => {
                tokens.push(Token::Operator(Operator::Newline));
                i += 1;
            }
            ';' => {
                tokens.push(Token::Operator(Operator::Semicolon));
                i += 1;
            }
            // 只认成对的 `&&`、`||` 与单个 `|`；单个 `&` 是后台执行，`|&` 等组合一并拒绝
            '&' | '|' => {
                let next = script.get(i + 1).copied();
                if next == Some(c) {
                    tokens.push(Token::Operator(if c == '&' {
                        Operator::And
                    } else {
                        Operator::Or
                    }));
                    i += 2;
                } else if c == '|' && next != Some('&') {
                    tokens.push(Token::Operator(Operator::Pipe));
                    i += 1;
                } else {
                    return None;
                }
            }
            // 词首的 `#` 起是注释
            '#' => return None,
            _ => {
                let (word, end, assignment) = lex_word(script, i, dialect)?;
                tokens.push(Token::Word { word, assignment });
                i = end;
            }
        }
    }
    Some(tokens)
}

/// 把命令文本拆成各段命令的参数列表，按出现顺序。不是纯命令（见模块说明）、为空或有空的命令位置（`ls ;; pwd`、`ls &&`）
/// 时为 None。
pub fn plain_commands(script: &str, dialect: ShellDialect) -> Option<Vec<Vec<String>>> {
    let chars: Vec<char> = script.chars().collect();
    let tokens = tokenize(&chars, dialect)?;
    let mut commands: Vec<Vec<String>> = Vec::new();
    let mut current: Vec<String> = Vec::new();
    // `&&`、`||`、`|` 之后必须还有一条命令（中间可以换行）
    let mut expect_command = false;
    for token in tokens {
        match token {
            Token::Word { word, assignment } => {
                if current.is_empty() && assignment {
                    return None;
                }
                current.push(word);
            }
            Token::Operator(operator) if !current.is_empty() => {
                commands.push(std::mem::take(&mut current));
                expect_command = !matches!(operator, Operator::Semicolon | Operator::Newline);
            }
            // 没有命令时遇到操作符：只容许空行与操作符后的换行
            Token::Operator(Operator::Newline) => {}
            Token::Operator(_) => return None,
        }
    }
    if !current.is_empty() {
        commands.push(current);
    } else if expect_command {
        return None;
    }
    (!commands.is_empty()).then_some(commands)
}

/// 按 POSIX shlex 拆词（与 Rust shlex 1.x 一致）：空白分词，词首 `#` 起到行尾是注释；单引号原样；双引号里 `\` 只转义
/// `` $ ` " \ `` 与换行；引号外 `\` 转义下一个字符。引号不闭合或以 `\` 结尾时为 None。
pub fn shlex_split(text: &str) -> Option<Vec<String>> {
    let chars: Vec<char> = text.chars().collect();
    let mut words = Vec::new();
    let mut i = 0;
    while let Some(&c) = chars.get(i) {
        if matches!(c, ' ' | '\t' | '\n') {
            i += 1;
            continue;
        }
        if c == '#' {
            i = chars[i..]
                .iter()
                .position(|&ch| ch == '\n')
                .map_or(chars.len(), |end| i + end + 1);
            continue;
        }
        let mut word = String::new();
        while let Some(&ch) = chars.get(i) {
            if matches!(ch, ' ' | '\t' | '\n') {
                break;
            }
            i += 1;
            match ch {
                '\'' => {
                    let close = i + chars[i..].iter().position(|&c| c == '\'')?;
                    word.extend(&chars[i..close]);
                    i = close + 1;
                }
                '"' => loop {
                    let inner = *chars.get(i)?;
                    i += 1;
                    if inner == '"' {
                        break;
                    }
                    if inner != '\\' {
                        word.push(inner);
                        continue;
                    }
                    let escaped = *chars.get(i)?;
                    i += 1;
                    if "$`\"\\".contains(escaped) {
                        word.push(escaped);
                    } else if escaped != '\n' {
                        word.push('\\');
                        word.push(escaped);
                    }
                },
                '\\' => {
                    let escaped = *chars.get(i)?;
                    i += 1;
                    if escaped != '\n' {
                        word.push(escaped);
                    }
                }
                _ => word.push(ch),
            }
        }
        words.push(word);
    }
    Some(words)
}

#[cfg(test)]
mod tests {
    use super::*;

    // 用例移植自 0.12 的 shell-words.test.ts（其中 bash 的部分移植自旧版 shell-command/src/bash.rs），期望值相同

    fn bash(script: &str) -> Option<Vec<Vec<String>>> {
        plain_commands(script, ShellDialect::Bash)
    }

    fn pwsh(script: &str) -> Option<Vec<Vec<String>>> {
        plain_commands(script, ShellDialect::Pwsh)
    }

    fn argv(commands: &[&[&str]]) -> Option<Vec<Vec<String>>> {
        Some(
            commands
                .iter()
                .map(|command| command.iter().map(|word| (*word).to_owned()).collect())
                .collect(),
        )
    }

    #[test]
    fn bash_splits_commands_joined_by_operators() {
        assert_eq!(bash("ls -1"), argv(&[&["ls", "-1"]]));
        assert_eq!(
            bash("ls && pwd; echo 'hi there' | wc -l"),
            argv(&[&["ls"], &["pwd"], &["echo", "hi there"], &["wc", "-l"]])
        );
        assert_eq!(bash("ls || true"), argv(&[&["ls"], &["true"]]));
    }

    #[test]
    fn bash_strips_quotes_and_joins_adjacent_segments() {
        assert_eq!(
            bash("echo \"hello world\""),
            argv(&[&["echo", "hello world"]])
        );
        assert_eq!(
            bash("git commit -m \"line1\nline2\""),
            argv(&[&["git", "commit", "-m", "line1\nline2"]])
        );
        assert_eq!(
            bash("echo \"/usr\"'/'\"local\"/bin"),
            argv(&[&["echo", "/usr/local/bin"]])
        );
        assert_eq!(
            bash("rg -n \"foo\" -g\"*.py\""),
            argv(&[&["rg", "-n", "foo", "-g*.py"]])
        );
        assert_eq!(
            bash("grep -n 'pattern' -g'*.txt'"),
            argv(&[&["grep", "-n", "pattern", "-g*.txt"]])
        );
        assert_eq!(bash("echo 123 456"), argv(&[&["echo", "123", "456"]]));
    }

    #[test]
    fn bash_newlines_separate_commands() {
        assert_eq!(bash("ls\npwd"), argv(&[&["ls"], &["pwd"]]));
        assert_eq!(bash("ls &&\n  pwd;\n\n"), argv(&[&["ls"], &["pwd"]]));
    }

    #[test]
    fn bash_rejects_everything_beyond_plain_commands() {
        for script in [
            "echo \"hi ${USER}\"",
            "echo \"$HOME\"",
            "echo $HOME",
            "echo $(pwd)",
            "echo `pwd`",
            "rg -g\"$VAR\" pattern",
            "rg -g\"$(pwd)\" pattern",
            "(ls)",
            "ls || (pwd && echo hi)",
            "ls > out.txt",
            "cat < in.txt",
            "echo hi & echo bye",
            "ls |& wc",
            "FOO=bar ls",
            "FOO=\"bar\" ls",
            "ls # comment",
            "{ ls; }",
            "[ -f x ]",
            "! ls",
            "echo a\\ b",
            "echo \"a\\\"b\"",
        ] {
            assert_eq!(bash(script), None, "{script}");
        }
    }

    #[test]
    fn bash_assignment_only_looks_at_the_unquoted_head() {
        assert_eq!(bash("'FOO=bar' ls"), argv(&[&["FOO=bar", "ls"]]));
        assert_eq!(bash("env FOO=bar ls"), argv(&[&["env", "FOO=bar", "ls"]]));
    }

    #[test]
    fn bash_rejects_empty_command_positions_and_open_quotes() {
        for script in [
            "ls &&",
            "&& ls",
            "ls ;; pwd",
            "ls | | wc",
            "",
            "   ",
            "\n",
            "echo \"abc",
            "echo 'abc",
        ] {
            assert_eq!(bash(script), None, "{script:?}");
        }
    }

    #[test]
    fn pwsh_backslash_is_a_path_separator() {
        assert_eq!(
            pwsh("Remove-Item C:\\tmp\\x -Force; git status"),
            argv(&[&["Remove-Item", "C:\\tmp\\x", "-Force"], &["git", "status"]])
        );
    }

    #[test]
    fn pwsh_rejects_its_own_syntax() {
        for script in [
            "echo $env:PATH",
            "echo a`nb",
            "del,-Force,C:\\foo",
            "@(1,2)",
            "if ($true) { ls }",
            "[void](ls)",
            "git --% status",
            "& git status",
        ] {
            assert_eq!(pwsh(script), None, "{script}");
        }
    }

    #[test]
    fn doubled_quotes_differ_between_dialects() {
        assert_eq!(pwsh("echo 'it''s'"), None);
        assert_eq!(bash("echo 'it''s'"), argv(&[&["echo", "its"]]));
    }

    fn words(list: &[&str]) -> Option<Vec<String>> {
        Some(list.iter().map(|word| (*word).to_owned()).collect())
    }

    #[test]
    fn shlex_matches_the_rust_crate() {
        assert_eq!(shlex_split("git status"), words(&["git", "status"]));
        assert_eq!(
            shlex_split("Start-Process 'https://example.com'"),
            words(&["Start-Process", "https://example.com"])
        );
        assert_eq!(
            shlex_split("a \"b \\\" \\x\" c\\ d"),
            words(&["a", "b \" \\x", "c d"])
        );
        assert_eq!(shlex_split("ls # comment\npwd"), words(&["ls", "pwd"]));
        assert_eq!(shlex_split("a#b"), words(&["a#b"]));
        assert_eq!(shlex_split("\"abc"), None);
        assert_eq!(shlex_split("'abc"), None);
        assert_eq!(shlex_split("abc\\"), None);
    }
}
