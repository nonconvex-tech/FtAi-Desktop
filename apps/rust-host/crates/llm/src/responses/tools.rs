//! Responses 的工具声明与本地派发共用同一份名称映射。会话保留本地注册名，
//! 线上使用的二元组存进已有的块签名，避免续聊时根据可能已经变化的工具表反推。

use std::collections::{HashMap, HashSet};

use ftai_ext::ResponsesTools;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::{ErrorCode, LlmError, StreamEvent, ToolSpec};

use super::{completed_status, non_blank};

#[derive(Clone, Debug, Hash, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct FunctionName {
    pub namespace: String,
    pub name: String,
}

impl ToolSpec {
    /// 仅在 Namespace 模式下生效。不同组可以有同名函数，本地仍按原注册名执行和审批。
    pub fn with_responses_name(
        mut self,
        namespace: impl Into<String>,
        name: impl Into<String>,
    ) -> Self {
        self.responses_name = Some(FunctionName {
            namespace: namespace.into(),
            name: name.into(),
        });
        self
    }

    fn function_name(&self) -> FunctionName {
        self.responses_name.clone().unwrap_or_else(|| FunctionName {
            // 使用应用自己的命名空间。部分上游把 functions 当成默认组，返回裸名，无法安全配对。
            namespace: "ftai".to_owned(),
            name: self.name.clone(),
        })
    }
}

fn function(tool: &ToolSpec, name: &str) -> Value {
    // Responses 默认 strict=true，显式关闭，保留可选参数。
    json!({
        "type": "function",
        "name": name,
        "description": tool.description,
        "parameters": tool.parameters(),
        "strict": false,
    })
}

pub(super) fn declarations(tools: &[ToolSpec], format: ResponsesTools) -> Vec<Value> {
    if format != ResponsesTools::Namespace {
        return tools
            .iter()
            .map(|tool| function(tool, &tool.name))
            .collect();
    }
    // 按组首次出现的次序、组内工具的原次序输出，不按哈希表顺序打乱提示缓存前缀。
    let mut groups: Vec<(String, Vec<Value>)> = Vec::new();
    for tool in tools {
        let FunctionName { namespace, name } = tool.function_name();
        let declaration = function(tool, &name);
        if let Some((_, tools)) = groups.iter_mut().find(|(group, _)| group == &namespace) {
            tools.push(declaration);
        } else {
            groups.push((namespace, vec![declaration]));
        }
    }
    groups
        .into_iter()
        .map(|(name, tools)| {
            json!({
                "type": "namespace", "name": name, "description": "Local tools.", "tools": tools,
            })
        })
        .collect()
}

#[derive(Default)]
pub(super) enum Bindings {
    /// 只解码字节流，没有发出请求的上下文。使用限定名，不能丢掉命名空间。
    #[default]
    Unbound,
    Flat,
    Namespaced(HashMap<FunctionName, String>),
}

impl Bindings {
    pub fn new(tools: &[ToolSpec], format: ResponsesTools) -> Result<Self, LlmError> {
        if format != ResponsesTools::Namespace {
            return Ok(Self::Flat);
        }
        let mut names = HashMap::new();
        for tool in tools {
            let key = tool.function_name();
            if key.namespace.trim().is_empty()
                || key.name.trim().is_empty()
                || names.insert(key, tool.name.clone()).is_some()
            {
                return Err(LlmError::unrecoverable(
                    ErrorCode::InvalidRequest,
                    "Invalid or duplicate namespaced function",
                ));
            }
        }
        Ok(Self::Namespaced(names))
    }

    /// 真实请求只解析本步声明的命名空间和函数名。禁止未命中时退回裸名，避免执行另一个同名工具。
    pub fn local(&self, namespace: Option<&str>, name: &str) -> Option<String> {
        match (self, namespace) {
            (Self::Namespaced(names), Some(ns)) => names
                .get(&FunctionName {
                    namespace: ns.into(),
                    name: name.into(),
                })
                .cloned(),
            (Self::Unbound, Some(ns)) => Some(format!("{ns}.{name}")),
            (Self::Flat | Self::Unbound, None) => Some(name.to_owned()),
            _ => None,
        }
    }
}

/// added、done、终态 output 可能分批给出调用身份。只补缺项，不允许已有的身份被改写。
pub(super) struct Call {
    index: usize,
    call_id: String,
    item_id: String,
    name: String,
    namespace: String,
    pub arguments: String,
}

impl Call {
    pub fn new(index: usize, item: &Value) -> Self {
        let field = |key: &str| item[key].as_str().unwrap_or_default().to_owned();
        Self {
            index,
            call_id: field("call_id"),
            item_id: field("id"),
            name: field("name"),
            namespace: field("namespace"),
            arguments: field("arguments"),
        }
    }

    pub fn complete(&mut self, item: &Value) -> bool {
        if item["type"] != "function_call" || !completed_status(item) {
            return false;
        }
        for (key, stored) in [
            ("call_id", &mut self.call_id),
            ("id", &mut self.item_id),
            ("name", &mut self.name),
            ("namespace", &mut self.namespace),
        ] {
            if let Some(value) = non_blank(&item[key]) {
                if !stored.is_empty() && stored != value {
                    return false;
                }
                value.clone_into(stored);
            }
        }
        true
    }

    fn id(&self) -> String {
        format!("{}|{}", self.call_id, self.item_id)
    }

    fn namespace(&self) -> Option<&str> {
        (!self.namespace.is_empty()).then_some(&self.namespace)
    }

    pub fn delta(&self, bindings: &Bindings, delta: &str) -> StreamEvent {
        StreamEvent::ToolCallDelta {
            index: self.index,
            id: self.id(),
            name: bindings
                .local(self.namespace(), &self.name)
                .unwrap_or_default(),
            arguments_delta: delta.to_owned(),
        }
    }
}

/// 全部调用都通过校验后才交给调用方；失败、截断、缺少 done 均不会产生可派发的工具项。
pub(super) fn finish_calls(
    mut calls: Vec<Call>,
    response: &Value,
    bindings: &Bindings,
) -> Result<Vec<StreamEvent>, LlmError> {
    let invalid = || {
        LlmError::new(
            ErrorCode::Transport,
            "Incomplete or conflicting Responses function call",
        )
    };
    let mut ids = HashSet::new();
    for item in response["output"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|item| item["type"] == "function_call")
    {
        let Some(call) = calls.iter_mut().find(|call| {
            non_blank(&item["call_id"]) == Some(&call.call_id)
                || non_blank(&item["id"]) == Some(&call.item_id)
        }) else {
            return Err(invalid());
        };
        if !call.complete(item) || !ids.insert(call.call_id.clone()) {
            return Err(invalid());
        }
        // 终态有时只补齐参数。若两份定稿仅 JSON 排版不同则兼容，语义相冲突时整批都不派发。
        if let Some(final_args) = non_blank(&item["arguments"]) {
            if call.arguments.trim().is_empty() {
                final_args.clone_into(&mut call.arguments);
            } else if call.arguments != final_args {
                let parse = |args: &str| serde_json::from_str::<Value>(args).map_err(|_| invalid());
                if parse(final_args)? != parse(&call.arguments)? {
                    return Err(invalid());
                }
            }
        }
    }
    ids.clear();
    let mut item_ids = HashSet::new();
    calls
        .into_iter()
        .map(|call| {
            if call.call_id.trim().is_empty()
                || call.name.trim().is_empty()
                || call.arguments.trim().is_empty()
                || call.call_id.contains('|')
                || call.item_id.contains('|')
                || (!call.item_id.is_empty() && !item_ids.insert(call.item_id.clone()))
                || !ids.insert(call.call_id.clone())
            {
                return Err(invalid());
            }
            let name = bindings
                .local(call.namespace(), &call.name)
                .ok_or_else(|| {
                    LlmError::unrecoverable(
                        ErrorCode::InvalidRequest,
                        "Undeclared Responses function namespace or name",
                    )
                })?;
            let signature = call
                .namespace()
                .map(|namespace| json!({"namespace":namespace, "name":call.name}).to_string());
            Ok(StreamEvent::ToolCall {
                index: call.index,
                id: call.id(),
                name,
                arguments: call.arguments,
                signature,
            })
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn default_group_round_trips_without_accepting_a_bare_function_call() {
        let tools = [ToolSpec::new(
            "tool_search",
            "Find tools",
            &json!({"type":"object"}),
        )];
        let groups = declarations(&tools, ResponsesTools::Namespace);
        let bindings = Bindings::new(&tools, ResponsesTools::Namespace).unwrap();
        // 实际上游对名为 functions 的组省略 namespace；即使只有一个候选也不猜测来源。
        assert_ne!(groups[0]["name"], "functions");
        let mut item = json!({
            "type":"function_call", "id":"fc_1", "call_id":"call_1",
            "name":"tool_search", "arguments":r#"{"query":"select:read"}"#
        });
        let decode = |item: &Value| {
            finish_calls(
                vec![Call::new(0, item)],
                &json!({"output":[item]}),
                &bindings,
            )
        };
        assert_eq!(decode(&item).unwrap_err().code, ErrorCode::InvalidRequest);
        item["namespace"] = groups[0]["name"].clone();
        let events = decode(&item).unwrap();
        let StreamEvent::ToolCall {
            name,
            signature: Some(signature),
            ..
        } = &events[0]
        else {
            panic!("expected a replayable tool call");
        };
        assert_eq!(name, "tool_search");
        assert_eq!(
            serde_json::from_str::<Value>(signature).unwrap(),
            json!({"namespace":groups[0]["name"], "name":"tool_search"})
        );
    }

    #[test]
    fn dispatch_uses_the_declared_pair_and_never_falls_back_to_a_bare_name() {
        let tools = [
            ToolSpec::new("read", "", &json!({})).with_responses_name("files", "read"),
            ToolSpec::new("lookup", "", &json!({})).with_responses_name("docs", "read"),
        ];
        let bindings = Bindings::new(&tools, ResponsesTools::Namespace).unwrap();
        let resolve = |ns: Value| {
            let call = Call::new(
                0,
                &json!({"namespace":ns, "name":"read", "call_id":"one", "arguments":"{}"}),
            );
            finish_calls(vec![call], &json!({}), &bindings).map(|events| match &events[0] {
                StreamEvent::ToolCall { name, .. } => name.clone(),
                _ => panic!(),
            })
        };
        assert_eq!(resolve(json!("files")).unwrap(), "read");
        assert_eq!(resolve(json!("docs")).unwrap(), "lookup");
        for unknown in [json!("unknown"), Value::Null] {
            assert_eq!(
                resolve(unknown).unwrap_err().code,
                ErrorCode::InvalidRequest
            );
        }
        assert!(
            Bindings::new(
                &[tools[0].clone(), tools[0].clone()],
                ResponsesTools::Namespace
            )
            .is_err()
        );
    }
}
