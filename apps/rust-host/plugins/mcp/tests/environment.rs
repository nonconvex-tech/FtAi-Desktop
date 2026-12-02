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
