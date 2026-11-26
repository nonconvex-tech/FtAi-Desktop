//! 插件声明的能力（package.json 的 `ftai.capabilities`，docs/rust-host/plugin-capabilities.md）。契约下限不低于
//! [`STRICT_CONTRACT`] 的插件按声明；更早的不看这一项（None），宿主当作声明了全部能力，详情页标「未声明能力」。安装门禁据此
//! 核对写法，宿主据此放行接口。

use ftai_ext::{Capabilities, Capability, STRICT_CONTRACT};
use serde_json::Value;

use crate::contract::parse;

/// 插件声明的能力；契约早于 2.3.0 的插件不用声明，为 None。写法不对（不是字符串的列表、有本版本不认识的能力名）时给出
/// 原因，门禁据此拒绝安装。
pub fn declared_capabilities(manifest: &Value) -> Result<Option<Capabilities>, String> {
    let strict = manifest
        .pointer("/ftai/contract")
        .and_then(Value::as_str)
        .and_then(|range| parse(range, true))
        .is_some_and(|required| required >= STRICT_CONTRACT);
    if !strict {
        return Ok(None);
    }
    let Some(declared) = manifest.pointer("/ftai/capabilities") else {
        return Ok(Some(Capabilities::default()));
    };
    let items = declared
        .as_array()
        .ok_or_else(|| "ftai.capabilities is not a list of strings".to_owned())?;
    items
        .iter()
        .map(|item| {
            let name = item
                .as_str()
                .ok_or_else(|| "ftai.capabilities is not a list of strings".to_owned())?;
            // 契约满足时还有不认识的名字，多半是写错了：在安装时报出，不等到调用时才发现
            Capability::parse(name).ok_or_else(|| format!("unknown capability `{name}`"))
        })
        .collect::<Result<_, _>>()
        .map(Some)
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    fn manifest(contract: &str, capabilities: Option<Value>) -> Value {
        let mut manifest = json!({ "ftai": { "contract": contract, "host": "./lib/index.js" } });
        if let Some(capabilities) = capabilities {
            manifest["ftai"]["capabilities"] = capabilities;
        }
        manifest
    }

    #[test]
    fn earlier_contracts_declare_everything() {
        let declared = declared_capabilities(&manifest("^2.2.0", Some(json!(["nope"]))));
        assert_eq!(declared, Ok(None));
    }

    #[test]
    fn strict_contracts_use_the_declaration() {
        let declared = declared_capabilities(&manifest("^2.3.0", Some(json!(["approval.answer"]))))
            .unwrap()
            .unwrap();
        assert!(declared.has(Capability::ApprovalAnswer));
        assert!(!declared.has(Capability::ToolsIntercept));
        assert_eq!(
            declared_capabilities(&manifest("^2.4.1", None)),
            Ok(Some(Capabilities::default()))
        );
    }

    #[test]
    fn malformed_declarations_are_reported() {
        assert_eq!(
            declared_capabilities(&manifest(
                "^2.3.0",
                Some(json!(["tools.intercept", "nope"]))
            )),
            Err("unknown capability `nope`".to_owned())
        );
        assert!(
            declared_capabilities(&manifest("^2.3.0", Some(json!("tools.intercept")))).is_err()
        );
        assert!(declared_capabilities(&manifest("^2.3.0", Some(json!([1])))).is_err());
    }
}
