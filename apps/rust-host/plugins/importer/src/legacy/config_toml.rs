//! 旧版的用户配置 `~/.ftai/config.toml`（同 0.12 导入器的 `config-toml.ts`）：导入用到的几节（MCP 服务器、记忆开关、Skill 与能力包
//! 的开关）。旧版读不出这个文件时整个配置无效、启动报错，这里同样把整类记为失败、下次再读，不当成「什么都没配」。各节的字段由导入
//! 时逐项核对。表转成 JSON 对象（键按文件里的顺序），日期时间转成字符串（它们不是表）。

use serde_json::{Map, Value};

use crate::errors::ImportError;
use crate::legacy_files::LegacyFiles;

const PATH: &str = "config.toml";

fn to_json(value: toml::Value) -> Value {
    match value {
        toml::Value::String(text) => Value::String(text),
        toml::Value::Integer(number) => Value::from(number),
        toml::Value::Float(number) => {
            serde_json::Number::from_f64(number).map_or(Value::Null, Value::Number)
        }
        toml::Value::Boolean(flag) => Value::Bool(flag),
        toml::Value::Datetime(datetime) => Value::String(datetime.to_string()),
        toml::Value::Array(items) => Value::Array(items.into_iter().map(to_json).collect()),
        toml::Value::Table(table) => Value::Object(
            table
                .into_iter()
                .map(|(key, value)| (key, to_json(value)))
                .collect(),
        ),
    }
}

/// 读旧版的 `config.toml`；文件不存在时为 None，不是合法 TOML 时为 `legacy-malformed`。
pub async fn read_legacy_config(
    legacy: &LegacyFiles,
) -> Result<Option<Map<String, Value>>, ImportError> {
    let Some(text) = legacy.read_text(PATH).await? else {
        return Ok(None);
    };
    let table: toml::Table = text.parse().map_err(|error: toml::de::Error| {
        ImportError::new(
            "legacy-malformed",
            format!("{PATH} is not valid TOML: {}", error.message()),
        )
    })?;
    Ok(Some(
        table
            .into_iter()
            .map(|(key, value)| (key, to_json(value)))
            .collect(),
    ))
}
