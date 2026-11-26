//! 旧版的模型提供方（`~/.ftai/models.json`，同 0.12 导入器的 `models-file.ts`）。同旧版主进程的读法：不是合法 JSON 时报错（旧版同样
//! 报错、不当成没有提供方），这一类记为失败、下次再读；`providers` 不是数组时当作没有提供方。单个条目的字段由换算时逐项核对。

use serde_json::Value;

use crate::errors::ImportError;
use crate::legacy_files::LegacyFiles;

const PATH: &str = "models.json";

/// 读旧版的提供方（条目原样，未核对字段）；文件不存在时为空列表。
pub async fn read_legacy_providers(legacy: &LegacyFiles) -> Result<Vec<Value>, ImportError> {
    let Some(value) = legacy.read_json(PATH).await? else {
        return Ok(Vec::new());
    };
    Ok(match value.get("providers") {
        Some(Value::Array(providers)) => providers
            .iter()
            .filter(|entry| entry.is_object())
            .cloned()
            .collect(),
        _ => Vec::new(),
    })
}
