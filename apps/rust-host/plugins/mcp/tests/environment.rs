//! 子进程的环境、HTTP 请求头与起进程之前的检查，照 0.12 的 tests/environment.test.ts。

use ftai_plugin_mcp::config::{
    HttpTransport, StdioTransport, Transport, parse_server_config, resolve_server,
};
use ftai_plugin_mcp::environment::{
    Environment, http_headers, stdio_environment, uses_static_token,
};
use ftai_plugin_mcp::transport::resolve_command;
use serde_json::{Value, json};

fn stdio(config: Value) -> StdioTransport {
    let mut object = config.as_object().cloned().unwrap_or_default();
    object.insert("command".into(), "x".into());
    match resolve_server("s", &parse_server_config(&Value::Object(object)).unwrap()).transport {
        Transport::Stdio(stdio) => stdio,
        Transport::Http(_) => unreachable!(),
    }
}

fn http(config: Value) -> HttpTransport {
    let mut object = config.as_object().cloned().unwrap_or_default();
    object.insert("url".into(), "https://example.com/mcp".into());
    match resolve_server("s", &parse_server_config(&Value::Object(object)).unwrap()).transport {
        Transport::Http(http) => http,
        Transport::Stdio(_) => unreachable!(),
    }
}

fn env(pairs: &[(&str, &str)]) -> Environment {
    pairs
        .iter()
        .map(|(key, value)| ((*key).to_owned(), (*value).to_owned()))
        .collect()
}

#[test]
fn only_whitelisted_variables_plus_env_vars_then_env() {
    let host = env(&[
        ("PATH", "/usr/bin"),
        ("HOME", "/home/u"),
        ("OPENAI_API_KEY", "secret"),
        ("GITHUB_TOKEN", "gh"),
        ("LANG", "zh_CN.UTF-8"),
    ]);
    let transport =
        stdio(json!({ "env_vars": ["GITHUB_TOKEN"], "env": { "LANG": "C", "EXTRA": "1" } }));
    assert_eq!(
        stdio_environment(&transport, &host, false),
        env(&[
            ("PATH", "/usr/bin"),
            ("HOME", "/home/u"),
            ("GITHUB_TOKEN", "gh"),
            ("LANG", "C"),
            ("EXTRA", "1"),
        ])
    );
}

#[test]
fn windows_names_are_case_insensitive_and_keep_the_host_spelling() {
    let host = env(&[
        ("Path", "C:\\Windows"),
        ("SystemRoot", "C:\\Windows"),
        ("HOME", "x"),
        ("GITHUB_TOKEN", "gh"),
    ]);
    let transport = stdio(json!({ "env_vars": ["github_token"] }));
    assert_eq!(
        stdio_environment(&transport, &host, true),
        env(&[
            ("Path", "C:\\Windows"),
            ("SystemRoot", "C:\\Windows"),
            ("GITHUB_TOKEN", "gh"),
        ])
    );
}

fn headers(pairs: &[(&str, &str)]) -> Vec<(String, String)> {
    pairs
        .iter()
        .map(|(key, value)| ((*key).to_owned(), (*value).to_owned()))
        .collect()
}

#[test]
fn fixed_headers_plus_headers_from_set_and_non_blank_variables() {
    let transport = http(json!({
        "http_headers": { "X-A": "1" },
        "env_http_headers": { "X-B": "B", "X-C": "C", "X-D": "D" }
    }));
    assert_eq!(
        http_headers("s", &transport, &env(&[("B", "b"), ("C", " ")]), false).unwrap(),
        headers(&[("X-A", "1"), ("X-B", "b")])
    );
}

#[test]
fn the_token_comes_from_bearer_token_env_var_and_must_be_set_and_non_empty() {
    let transport = http(json!({ "bearer_token_env_var": "MY_TOKEN" }));
    assert_eq!(
        http_headers("s", &transport, &env(&[("MY_TOKEN", "t")]), false).unwrap(),
        headers(&[("Authorization", "Bearer t")])
    );
    assert!(
        http_headers("s", &transport, &env(&[]), false)
            .unwrap_err()
            .0
            .contains("is not set")
    );
    assert!(
        http_headers("s", &transport, &env(&[("MY_TOKEN", "")]), false)
            .unwrap_err()
            .0
            .contains("is empty")
    );
}

#[test]
fn static_tokens_are_a_token_variable_or_an_authorization_header_with_a_value() {
    let none = env(&[]);
    assert!(uses_static_token(
        &http(json!({ "bearer_token_env_var": "T" })),
        &none,
        false
    ));
    assert!(uses_static_token(
        &http(json!({ "http_headers": { "authorization": "Basic x" } })),
        &none,
        false
    ));
    let from_env = http(json!({ "env_http_headers": { "Authorization": "AUTH" } }));
    assert!(!uses_static_token(&from_env, &none, false));
    assert!(uses_static_token(&from_env, &env(&[("AUTH", "x")]), false));
    assert!(!uses_static_token(&http(json!({})), &none, false));
}

#[test]
fn commands_are_found_on_the_child_path_and_paths_are_relative_to_the_cwd() {
    let exe = std::env::current_exe().unwrap();
    let dir = exe.parent().unwrap();
    let name = exe.file_name().unwrap().to_str().unwrap();
    let tmp = std::env::temp_dir();
    let windows = cfg!(windows);
    let path = env(&[("PATH", dir.to_str().unwrap())]);
    assert_eq!(
        resolve_command(name, &path, &tmp, windows).unwrap(),
        dir.join(name)
    );
    assert!(resolve_command(exe.to_str().unwrap(), &env(&[]), &tmp, windows).is_ok());
    assert!(resolve_command(&format!("./{name}"), &env(&[]), dir, windows).is_ok());
}

#[test]
fn a_missing_command_or_cwd_fails_before_spawning() {
    let exe = std::env::current_exe().unwrap();
    let dir = exe.parent().unwrap();
    let tmp = std::env::temp_dir();
    let windows = cfg!(windows);
    let path = env(&[("PATH", dir.to_str().unwrap())]);
    let error = resolve_command("ftai-missing-binary", &path, &tmp, windows).unwrap_err();
    assert!(
        error.to_string().contains("was not found on PATH"),
        "{error}"
    );
    let missing = tmp.join("ftai-missing-binary");
    let error = resolve_command(missing.to_str().unwrap(), &env(&[]), &tmp, windows).unwrap_err();
    assert!(error.to_string().contains("was not found"), "{error}");
    let error = resolve_command(
        exe.to_str().unwrap(),
        &env(&[]),
        &tmp.join("ftai-missing-dir"),
        windows,
    )
    .unwrap_err();
    assert!(error.to_string().contains("does not exist"), "{error}");
}

#[test]
fn windows_tries_pathext_first_unless_the_name_has_an_extension() {
    // Node 的安装目录里 `npx`（给 sh 用的脚本）与 `npx.cmd` 并存：不带扩展名的命令名只按 PATHEXT 找，选中 `npx.cmd`。
    // 扩展名按 PATHEXT 的写法拼上，大小写不敏感的文件系统（Windows、默认的 macOS）上都能命中，所以按小写比对。
    let dir = tempfile::tempdir().unwrap();
    for name in ["npx", "npx.cmd", "server.js", "server.js.cmd"] {
        std::fs::write(dir.path().join(name), "").unwrap();
    }
    let path = env(&[
        ("Path", dir.path().to_str().unwrap()),
        ("PATHEXT", ".COM;.EXE;.BAT;.CMD"),
    ]);
    let cwd = dir.path();
    let resolved = |command: &str, env: &Environment| {
        let program = resolve_command(command, env, cwd, true).unwrap();
        assert_eq!(program.parent(), Some(dir.path()));
        program
            .file_name()
            .unwrap()
            .to_str()
            .unwrap()
            .to_lowercase()
    };
    assert_eq!(resolved("npx", &path), "npx.cmd");
    // 带点的名字先试原名，同 0.12 的 cross-spawn
    assert_eq!(resolved("server.js", &path), "server.js");
    // 路径里的点不算命令名带扩展名
    let direct = dir.path().join("npx");
    assert_eq!(resolved(direct.to_str().unwrap(), &env(&[])), "npx.cmd");
}
