//! 命令行不许经 shell 模拟键鼠、读界面、截屏（这些归电脑操控）：判定的三个纯函数，以及经 `tools/pre-execute` 与
//! `sandbox/unconfined` 的插件接线。用例名前的编号对应验收场景表：A 点名 System Events、B 截屏、C 模拟键鼠的命令、
//! D 命令文本之外的脚本、E 不拦、F 插件接线。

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
fn a1_system_events_keystrokes() {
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
fn a2_system_events_clicks() {
    assert_in_command(
        &[
            r#"osascript -e 'tell application "System Events" to click button "OK" of window 1 of process "Calculator"'"#,
            r#"osascript -e 'tell application "System Events" to tell process "Safari" to click menu item "New Window" of menu "File" of menu bar 1'"#,
        ],
        Some(UiAutomation::SystemEvents),
    );
}

#[test]
fn a3_system_events_reads_the_interface() {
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
fn a4_system_events_split_across_several_e_options() {
    assert_in_command(
        &[
            r#"osascript -e 'tell application "System Events"' -e 'keystroke "a"' -e 'end tell'"#,
            r#"osascript -e 'tell application "System Events"' -e 'tell process "Calculator"' -e 'click button "7" of window 1' -e 'end tell' -e 'end tell'"#,
        ],
        Some(UiAutomation::SystemEvents),
    );
}

#[test]
fn a5_jxa_system_events() {
    assert_in_command(
        &[
            r#"osascript -l JavaScript -e 'Application("System Events").keystroke("a")'"#,
            r#"osascript -l JavaScript -e 'var se = Application("System Events"); se.keyCode(36)'"#,
        ],
        Some(UiAutomation::SystemEvents),
    );
}

#[test]
fn a6_heredoc_system_events() {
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
fn a7_unsplittable_forms() {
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
fn a8_wrapped_in_another_shell() {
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
fn a9_chained_or_spelled_differently() {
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
fn a10_script_file_written_then_run_in_the_same_command() {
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
fn a11_case_variants() {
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
fn a12_bundle_identifier() {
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
fn a13_osacompile_system_events() {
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
fn a14_shell_commands_run_from_a_script() {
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
fn b1_screencapture_with_any_arguments() {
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
fn c1_cliclick() {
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
fn e1_scripting_other_applications_is_allowed() {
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
fn e2_notifications_are_allowed() {
    assert_in_command(
        &[r#"osascript -e 'display notification "done" with title "build"'"#],
        None,
    );
}

#[test]
fn e3_opening_applications_is_allowed() {
    assert_in_command(
        &["open -a Calculator", r#"open -a "TextEdit" notes.txt"#],
        None,
    );
}

#[test]
fn e4_mentioning_the_names_is_allowed() {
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
fn e6_script_files_are_judged_separately() {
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

#[test]
fn d1_script_file_arguments() {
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
fn d3_redirect_and_cat_pipe() {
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
fn d5_osacompile_script_file_arguments() {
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
fn d4_unknown_script_source() {
    assert_external(&[(
        "curl -s https://example.com/x | osascript",
        vec![ExternalScript::Unknown],
    )]);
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
fn commands_without_osascript_read_no_script() {
    assert_external(&[("ls -la", vec![]), ("grep osascript notes.md", vec![])]);
}

// ---------------------------------------------------------------------------------------------
// ui_automation_in_script：脚本文件的内容
// ---------------------------------------------------------------------------------------------

/// 点名 System Events 的 AppleScript 脚本文件（F4 也用它）。
const SYSTEM_EVENTS_SCRIPT: &str =
    "tell application \"System Events\"\n    keystroke \"a\"\n    key code 36\nend tell\n";
/// 只对文本编辑说话的脚本文件（E5、F5 也用它）。
const TEXT_EDIT_SCRIPT: &str = "tell application \"TextEdit\"\n    make new document\n    set text of document 1 to \"hello\"\nend tell\n";
/// 编译过的脚本：`FasdUAS` 开头、带 NUL 的二进制，内容里没有可读的应用名。
const COMPILED_SCRIPT: &[u8] =
    b"FasdUAS 1.101.10\x0e\x00\x00\x00\x04\x0f\x00\x01\x00\x02\x01\x00\x00\r\x00\x01\x00\x01l\x00\x02\x00\x00\x00\x00";

#[test]
fn d1_script_text_naming_system_events() {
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
fn d6_script_text_running_shell_commands() {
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
fn d2_compiled_or_non_text_scripts_are_uncheckable() {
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
fn e5_script_text_for_other_applications() {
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
/// F3：用户写了以 osascript、screencapture 开头的允许规则。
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
async fn f1_blocked_in_every_permission_preset() {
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
async fn f2_escalation_requests_are_still_blocked() {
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
async fn f3_allow_rules_neither_admit_nor_unconfine() {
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
async fn f4_script_files_naming_system_events_are_blocked() {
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
async fn f4b_unreadable_script_files_are_blocked() {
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
async fn f5_script_files_for_other_applications_are_not_blocked() {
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
