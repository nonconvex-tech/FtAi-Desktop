//! 待办清单工具 `todo_write`（0.12 的 `tool-todo`，组合包配置 `allowParallelInProgress: true`）：模型每次给出整份清单，记成会话里的
//! 一条 `todo/write`；界面按「最后一次写下的清单，新的一轮开始时清空」显示（同 0.12 的 `todos` 投影，见 [`todos`]）。
//!
//! 参数先按 schema 校验（未声明的条目字段直接报错，记下的清单与模型以为写下的一致），再照 0.12 的 toTodoList 去掉首尾空白、
//! 拒绝空的与重复的内容；允许多个同时进行，所以不限 `in_progress` 的个数。

use std::path::PathBuf;
use std::sync::{Arc, Weak};

use ftai_ext::{ToolExecution, ToolSchema};
use ftai_framework::{Context, PluginSpec};
use ftai_session::Event;
use futures::FutureExt;
use futures::future::BoxFuture;
use serde_json::{Value, json};

use crate::args;
use crate::engine::Engine;
use crate::registry::{TOOLS, Tool, ToolExecutor, ToolResult};
use crate::remote::ENGINE;

pub const NAME: &str = "todo_write";
/// 只写一次「开头列计划」的说法时，flash 级模型开头写一次清单就不再更新，界面一直停在 0/N：
/// 这里按调用时机逐条写明（开始前、每步做完、计划变化、最终回复前），并说明用户在实时看这份清单，以及单轮重置、清空与内容去重边界。
const DESCRIPTION: &str = "Show the user a live checklist of your progress on multi-step work. The user watches this list while you work, so a list you stop updating looks like the work has stalled.

Use it when the task needs 3 or more distinct steps, or when the user gives several tasks at once. Skip it for simple tasks.

1. Before you start, call it with every step: the first one `in_progress`, the rest `pending`.
2. Each time you finish a step, call it again before you start the next one: mark the finished step `completed` and the next step `in_progress`. Do not save updates for the end.
3. When the plan changes, send the revised list: add new steps and remove steps you no longer need.
4. Before your final reply, call it so that every finished step is `completed` and dropped steps are removed.

Keep one todo `in_progress` at a time. Mark several `in_progress` only when those steps really run at the same time. This checklist tracks single-turn progress only and resets on every user turn (use a persisted goal for multi-round autonomous work); pass `[]` to clear it, and keep each trimmed `content` non-empty and unique.";

/// 参数 schema，同 0.12 交给模型的那份。
fn parameters() -> Value {
    json!({
        "type": "object",
        "properties": {
            "todos": {
                "type": "array",
                "description": "The COMPLETE task list, replacing any previous list.",
                "items": {
                    "type": "object",
                    "additionalProperties": false,
                    "properties": {
                        "content": { "type": "string", "description": "What the task is — a short imperative line." },
                        "status": {
                            "type": "string",
                            "description": "pending (not started) | in_progress (now) | completed (done).",
                            "enum": ["pending", "in_progress", "completed"]
                        }
                    },
                    "required": ["content", "status"]
                }
            }
        },
        "required": ["todos"]
    })
}

/// 会话此刻的待办清单（0.12 的 `todos` 投影）：最后一条 `todo/write` 的清单，`turn/start` 清空；还没写过时为 null。
pub fn todos(events: &[Event]) -> Value {
    let mut todos = Value::Null;
    for event in events {
        match event.kind.as_str() {
            "todo/write" => todos = event.data["todos"].clone(),
            "turn/start" => todos = Value::Null,
            _ => {}
        }
    }
    todos
}

/// 规整模型给的清单（0.12 的 toTodoList）：schema 已经保证每条只有字符串的 `content` 与合法的 `status`。
fn todo_list(raw: &[Value]) -> Result<Vec<Value>, String> {
    let mut todos = Vec::new();
    let mut seen = std::collections::HashSet::new();
    for item in raw {
        let content = args::js_trim(item["content"].as_str().unwrap_or_default());
        if content.is_empty() {
            return Err("invalid todo: `content` must be a non-empty string".into());
        }
        if !seen.insert(content.to_owned()) {
            return Err(format!(
                "invalid todos: duplicate content {}",
                serde_json::to_string(content).expect("strings serialize")
            ));
        }
        todos.push(json!({ "content": content, "status": item["status"] }));
    }
    Ok(todos)
}

struct TodoWrite {
    engine: Weak<Engine>,
}

impl ToolExecutor for TodoWrite {
    fn execute(&self, exec: ToolExecution, _cwd: PathBuf) -> BoxFuture<'static, ToolResult> {
        let engine = self.engine.clone();
        async move { write(engine, exec) }.boxed()
    }
}

fn write(engine: Weak<Engine>, exec: ToolExecution) -> ToolResult {
    let value = args::parse(&exec.arguments);
    let violations = args::violations(&parameters(), &value);
    if !violations.is_empty() {
        return ToolResult::failed(
            &format!("invalid arguments: {}", violations.join("; ")),
            "ToolArgsError",
            "INVALID_ARGS",
        );
    }
    let todos = match todo_list(value["todos"].as_array().map_or(&[][..], Vec::as_slice)) {
        Ok(todos) => todos,
        Err(message) => return ToolResult::error(&message),
    };
    let recorded = engine
        .upgrade()
        .ok_or_else(|| anyhow::anyhow!("the agent core is gone"))
        .and_then(|engine| {
            engine
                .session(&exec.agent.id)?
                .ok_or_else(|| anyhow::anyhow!("session {} is not open", exec.agent.id))
        })
        .and_then(|session| {
            session.record_one(Event::new("todo/write", json!({ "todos": todos })))
        });
    if let Err(error) = recorded {
        return ToolResult::error(&format!("{error:#}"));
    }
    ToolResult::ok(summary(&todos))
}

/// 写入成功后回给模型的话。还有没做完的项时带上下一次该在什么时候调用：只报数时模型常常就此不再更新清单。
fn summary(todos: &[Value]) -> String {
    let count = |status: &str| todos.iter().filter(|todo| todo["status"] == status).count();
    let completed = count("completed");
    if todos.is_empty() {
        "Cleared the todo list.".into()
    } else if completed == todos.len() {
        format!("Updated todo list: all {completed} completed.")
    } else {
        format!(
            "Updated todo list: {} pending, {} in progress, {completed} completed. As soon as a step is done, call todo_write again before you start the next one, and once more before your final reply.",
            count("pending"),
            count("in_progress"),
        )
    }
}

/// 作为一个核心插件注册（同 0.12 组合里的 tool-todo 一行），停用时工具随之撤销。
pub fn plugin() -> PluginSpec {
    PluginSpec::new("tool-todo", |ctx: Context, (): ()| async move {
        let registry = ctx
            .get(TOOLS)
            .ok_or_else(|| anyhow::anyhow!("tool registry is gone"))?;
        let engine = ctx
            .get(ENGINE)
            .ok_or_else(|| anyhow::anyhow!("agent engine is gone"))?;
        registry.register(
            &ctx,
            None,
            Tool {
                schema: ToolSchema {
                    name: NAME.into(),
                    description: DESCRIPTION.into(),
                    parameters: parameters(),
                },
                executor: Arc::new(TodoWrite {
                    engine: Arc::downgrade(&engine),
                }),
                needs_approval: false,
            },
        )?;
        Ok(())
    })
    .inject(&[TOOLS.name(), ENGINE.name()])
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_list_is_the_last_write_until_the_next_turn() {
        let write = |todos: Value| Event::new("todo/write", json!({ "todos": todos }));
        let turn = Event::new("turn/start", json!({ "turn": 2 }));
        let first = json!([{ "content": "a", "status": "pending" }]);
        let second = json!([{ "content": "b", "status": "completed" }]);
        assert_eq!(todos(&[]), Value::Null);
        assert_eq!(
            todos(&[write(first.clone()), write(second.clone())]),
            second
        );
        assert_eq!(todos(&[write(first.clone()), turn.clone()]), Value::Null);
        assert_eq!(todos(&[write(first), turn, write(second.clone())]), second);
    }

    #[test]
    fn the_summary_says_when_to_call_again_until_everything_is_done() {
        let item = |status: &str| json!({ "content": status, "status": status });
        assert_eq!(summary(&[]), "Cleared the todo list.");
        assert_eq!(
            summary(&[item("completed")]),
            "Updated todo list: all 1 completed."
        );
        assert_eq!(
            summary(&[item("completed"), item("in_progress"), item("pending")]),
            "Updated todo list: 1 pending, 1 in progress, 1 completed. As soon as a step is done, call todo_write again before you start the next one, and once more before your final reply."
        );
    }

    #[test]
    fn contents_are_trimmed_and_must_be_unique_and_non_empty() {
        let item = |content: &str| json!({ "content": content, "status": "in_progress" });
        assert_eq!(
            todo_list(&[item("  a  "), item("b")]).unwrap(),
            [item("a"), item("b")]
        );
        assert_eq!(
            todo_list(&[item(" \n ")]).unwrap_err(),
            "invalid todo: `content` must be a non-empty string"
        );
        assert_eq!(
            todo_list(&[item("a\""), item(" a\" ")]).unwrap_err(),
            "invalid todos: duplicate content \"a\\\"\""
        );
    }
}
