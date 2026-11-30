//! `ftai plugin --profile <名> add <包> | remove <包名> | list`：管理 profile 的插件，供 `ftai app --profile <名>` 加载（宿主一侧
//! 见 crates/plugin-host/src/profiles.rs，项目规格文档 的「外部应用」）。只管 profile：用户自己的插件在设置页装，没给
//! `--profile` 时报参数错。
//!
//! - `add`：参数像本地的包文件（以 `.tgz`、`.tar.gz` 结尾，或以 `.`、`/`、`~` 开头）时按包文件装，换成绝对路径交给宿主；
//!   其余按源上的「包名[@版本、范围或标签]」装。profile 不存在时建出来。
//! - `remove`：卸载。
//! - `list`：每行一个插件与版本，没加载起来的写原因。

use std::path::PathBuf;
use std::process::ExitCode;

use serde_json::{Value, json};

use crate::host::CallError;
use crate::messages::Text;

#[derive(Debug, PartialEq)]
pub enum Action {
    Add(String),
    Remove(String),
    List,
}

#[derive(Debug, PartialEq)]
pub struct PluginArgs {
    pub profile: String,
    pub action: Action,
}

#[derive(Debug, PartialEq)]
pub enum BadArgs {
    /// 没给 `--profile`：用户自己的插件在设置页装。
    MissingProfile,
    #[allow(dead_code)]
    UnknownOption(String),
    #[allow(dead_code)]
    MissingValue(String),
    /// 不是 `add <包>`、`remove <包名>`、`list` 之一。
    Usage,
}

/// 从 `clap::ArgMatches` 构造 [`PluginArgs`]。
pub fn from_matches(matches: &clap::ArgMatches) -> Result<PluginArgs, BadArgs> {
    let positional: Vec<&str> = matches
        .get_many::<String>("positional")
        .into_iter()
        .flatten()
        .map(String::as_str)
        .collect();
    let action = match positional.as_slice() {
        ["add", package] => Action::Add((*package).to_owned()),
        ["remove", name] => Action::Remove((*name).to_owned()),
        ["list"] => Action::List,
        _ => return Err(BadArgs::Usage),
    };
    let profile = matches
        .get_one::<String>("profile")
        .filter(|value| !value.is_empty())
        .cloned()
        .ok_or(BadArgs::MissingProfile)?;
    Ok(PluginArgs { profile, action })
}

/// `plugin` 之后的参数。`--profile` 写在动作前后都行。
#[cfg(test)]
pub fn parse(args: &[&str]) -> Result<PluginArgs, BadArgs> {
    let mut profile = None;
    let mut positional = Vec::new();
    let mut rest = args.iter();
    while let Some(&arg) = rest.next() {
        if let Some(value) = arg.strip_prefix("--profile=") {
            profile = Some(value.to_owned());
        } else if arg == "--profile" {
            let value = rest
                .next()
                .ok_or_else(|| BadArgs::MissingValue("--profile".into()))?;
            profile = Some((*value).to_owned());
        } else if arg.starts_with('-') {
            return Err(BadArgs::UnknownOption(arg.to_owned()));
        } else {
            positional.push(arg);
        }
    }
    let action = match positional.as_slice() {
        ["add", package] => Action::Add((*package).to_owned()),
        ["remove", name] => Action::Remove((*name).to_owned()),
        ["list"] => Action::List,
        _ => return Err(BadArgs::Usage),
    };
    let profile = profile
        .filter(|profile| !profile.is_empty())
        .ok_or(BadArgs::MissingProfile)?;
    Ok(PluginArgs { profile, action })
}

/// 像本地包文件：npm 打出的包是 `.tgz`；源上的包名不会以 `.`、`/`、`~` 开头。
fn looks_like_tarball(package: &str) -> bool {
    package.ends_with(".tgz")
        || package.ends_with(".tar.gz")
        || package.starts_with(['.', '/', '~'])
}

/// 包文件的绝对路径：相对路径按当前目录算，`~/` 按用户目录。找不到文件时报错。
fn tarball_path(package: &str) -> anyhow::Result<PathBuf> {
    let path = match package.strip_prefix("~/") {
        Some(rest) => std::env::home_dir()
            .ok_or_else(|| anyhow::anyhow!("no home directory"))?
            .join(rest),
        None => PathBuf::from(package),
    };
    std::fs::canonicalize(&path).map_err(|error| anyhow::anyhow!("{}: {error}", path.display()))
}

/// 跑这个命令，返回退出码：成功 0，宿主报错或连不上 1。
pub async fn plugin(text: Text, args: PluginArgs) -> anyhow::Result<ExitCode> {
    let (_, client) = super::connect().await?;
    let profile = &args.profile;
    let called = match &args.action {
        Action::Add(package) if looks_like_tarball(package) => {
            let path = match tarball_path(package) {
                Ok(path) => path,
                Err(error) => return Ok(fail(text.tarball_unreadable(&format!("{error:#}")))),
            };
            client
                .call(
                    "profiles.install",
                    json!({ "profile": profile, "tarball": path }),
                )
                .await
        }
        Action::Add(spec) => {
            client
                .call(
                    "profiles.install",
                    json!({ "profile": profile, "spec": spec }),
                )
                .await
        }
        Action::Remove(name) => {
            client
                .call(
                    "profiles.uninstall",
                    json!({ "profile": profile, "name": name }),
                )
                .await
        }
        Action::List => {
            client
                .call("profiles.plugins", json!({ "profile": profile }))
                .await
        }
    };
    let result = match called {
        Ok(result) => result,
        Err(error) => return Ok(fail(explain(text, profile, &error))),
    };
    match &args.action {
        Action::Add(_) => {
            let name = result["name"].as_str().unwrap_or_default();
            let version = plugins(&result["plugins"])
                .find(|plugin| plugin["name"] == name)
                .and_then(|plugin| plugin["version"].as_str())
                .unwrap_or_default();
            say!("{}", text.plugin_added(name, version, profile));
        }
        Action::Remove(name) => say!("{}", text.plugin_removed(name, profile)),
        Action::List => {
            let mut empty = true;
            for plugin in plugins(&result) {
                empty = false;
                say!("{}", line(text, plugin));
            }
            if empty {
                say!("{}", text.no_plugins(profile));
            }
        }
    }
    Ok(ExitCode::SUCCESS)
}

fn plugins(list: &Value) -> impl Iterator<Item = &Value> {
    list.as_array().into_iter().flatten()
}

/// `list` 的一行：「包名 版本」，没加载起来的写原因。
fn line(text: Text, plugin: &Value) -> String {
    let name = plugin["name"].as_str().unwrap_or_default();
    match plugin.get("failure").filter(|failure| !failure.is_null()) {
        Some(failure) => text.plugin_not_loaded(
            name,
            failure["code"].as_str().unwrap_or_default(),
            failure["message"].as_str().unwrap_or_default(),
        ),
        None => format!("{name} {}", plugin["version"].as_str().unwrap_or_default()),
    }
}

fn fail(reason: String) -> ExitCode {
    eprintln!("{reason}");
    ExitCode::FAILURE
}

/// 宿主报的错，写给用户看：点名了包的列出包，否则附上宿主的说明（给排查看）。
fn explain(text: Text, profile: &str, error: &CallError) -> String {
    let CallError::Remote {
        code,
        message,
        details,
        ..
    } = error
    else {
        return text.failed(&super::explain(text, error));
    };
    let packages: Vec<&str> = details["packages"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .collect();
    let detail = if packages.is_empty() {
        message.clone()
    } else {
        packages.join(", ")
    };
    match code.as_str() {
        "profile/not-found" => text.profile_not_found(profile),
        _ => text
            .install_problem(code, &detail)
            .unwrap_or_else(|| text.failed(&super::explain(text, error))),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn actions_need_a_profile() {
        assert_eq!(
            parse(&["--profile", "od", "add", "./x.tgz"]),
            Ok(PluginArgs {
                profile: "od".into(),
                action: Action::Add("./x.tgz".into()),
            })
        );
        assert_eq!(
            parse(&["remove", "@acme/od", "--profile=od"]),
            Ok(PluginArgs {
                profile: "od".into(),
                action: Action::Remove("@acme/od".into()),
            })
        );
        assert_eq!(
            parse(&["list", "--profile", "od"]).map(|args| args.action),
            Ok(Action::List)
        );
        assert_eq!(parse(&["list"]), Err(BadArgs::MissingProfile));
        assert_eq!(parse(&["--profile=", "list"]), Err(BadArgs::MissingProfile));
        assert_eq!(
            parse(&["list", "--profile"]),
            Err(BadArgs::MissingValue("--profile".into()))
        );
        assert_eq!(
            parse(&["--profile", "od", "list", "--json"]),
            Err(BadArgs::UnknownOption("--json".into()))
        );
        for args in [
            &["--profile", "od"][..],
            &["--profile", "od", "add"],
            &["--profile", "od", "add", "a", "b"],
            &["--profile", "od", "install", "a"],
        ] {
            assert_eq!(parse(args), Err(BadArgs::Usage), "{args:?}");
        }
    }

    #[test]
    fn tarballs_are_told_from_registry_names() {
        for package in [
            "od.tgz",
            "./od",
            "../dist/od-1.0.0.tgz",
            "/tmp/od.tar.gz",
            "~/od.tgz",
        ] {
            assert!(looks_like_tarball(package), "{package}");
        }
        for package in ["od", "@acme/od", "@acme/od@1.2.3", "od@^1"] {
            assert!(!looks_like_tarball(package), "{package}");
        }
    }
}
