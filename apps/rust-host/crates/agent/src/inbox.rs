//! 会话的待处理输入（0.12 的 `agent-loop` 的 ReactLoopInbox 与 inbox 投影）：两张清单，`next-turn` 是排队的消息，每轮开始时
//! 认领一条；`next-step` 是插话，在下一步开始时全部认领。每次改动记一条 `agent/inbox/spliced`，清单从日志折叠出来，
//! 宿主重启后原样还在（不会自动运行，等下一次发送）。0.12 的每次发送都经过这里，空闲时也是先排进 `next-turn` 再认领。

use serde_json::{Value, json};

/// 改哪张清单。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Target {
    NextTurn,
    NextStep,
}

impl Target {
    pub fn as_str(self) -> &'static str {
        match self {
            Target::NextTurn => "next-turn",
            Target::NextStep => "next-step",
        }
    }
}

#[derive(Debug, Clone, Default, PartialEq)]
pub struct Inbox {
    pub next_turn: Vec<Value>,
    pub next_step: Vec<Value>,
}

impl Inbox {
    /// 从会话日志折叠出来，同 0.12 的 inbox 投影：从头折叠整个日志，分叉继承的前缀里的改动也算。分叉时继承来的输入
    /// 由核心当场记下撤掉（[`clear_inherited`]），两个宿主读同一份日志折叠出的相同。
    pub fn fold(events: &[ftai_session::Event]) -> Inbox {
        let mut inbox = Inbox::default();
        for event in events {
            if event.kind == "agent/inbox/spliced" {
                inbox.apply(&event.data);
            }
        }
        inbox
    }

    /// 折进一条 `agent/inbox/spliced`。越界的按清单长度截断（宿主自己写的不会越界；0.12 遇到越界会拒绝打开会话）。
    pub fn apply(&mut self, splice: &Value) {
        let list = match splice["target"].as_str() {
            Some("next-step") => &mut self.next_step,
            _ => &mut self.next_turn,
        };
        let start = (splice["start"].as_u64().unwrap_or(0) as usize).min(list.len());
        let removed =
            (splice["removedCount"].as_u64().unwrap_or(0) as usize).min(list.len() - start);
        let inserted = splice["inserted"].as_array().cloned().unwrap_or_default();
        list.splice(start..start + removed, inserted);
    }

    pub fn list(&self, target: Target) -> &[Value] {
        match target {
            Target::NextTurn => &self.next_turn,
            Target::NextStep => &self.next_step,
        }
    }

    pub fn has_pending(&self) -> bool {
        !self.next_turn.is_empty() || !self.next_step.is_empty()
    }

    /// 一条待处理消息在哪张清单的第几个。
    pub fn locate(&self, id: &str) -> Option<(Target, usize)> {
        [Target::NextTurn, Target::NextStep]
            .into_iter()
            .find_map(|target| {
                self.list(target)
                    .iter()
                    .position(|message| message["id"] == id)
                    .map(|index| (target, index))
            })
    }

    /// 这次发送（界面给的请求 id）是否已经在清单里。
    pub fn has_request(&self, request_id: &str) -> bool {
        self.next_turn
            .iter()
            .chain(&self.next_step)
            .any(|message| is_request(message, request_id))
    }

    /// 一次改动要记的事件数据（0.12 的 ReactLoopInbox.mutate）：没删也没插时为 None，不记。`discard` 表示删掉的是
    /// 取消而不是认领（删除、清空），记 `outcome: "canceled"`。返回事件数据与删掉的消息。
    pub fn splice(
        &self,
        target: Target,
        start: usize,
        delete_count: usize,
        inserted: Vec<Value>,
        discard: bool,
    ) -> Option<(Value, Vec<Value>)> {
        let list = self.list(target);
        let start = start.min(list.len());
        let delete_count = delete_count.min(list.len() - start);
        if delete_count == 0 && inserted.is_empty() {
            return None;
        }
        let mut data = json!({ "target": target.as_str(), "start": start });
        if delete_count > 0 {
            data["removedCount"] = delete_count.into();
        }
        data["inserted"] = inserted.into();
        if discard && delete_count > 0 {
            data["outcome"] = "canceled".into();
        }
        Some((data, list[start..start + delete_count].to_vec()))
    }
}

/// 撤掉分叉继承来的待处理输入（0.12 界面在分叉后逐条删掉，见它的 settleFork）：继承的前缀折叠出的每一条，
/// 插话在前、排队在后，各记一次取消。分叉点之前排进来、之后才轮到的输入属于来源后来的轮次，不能在新会话里先运行；
/// 子 agent 也一样，父会话排着的输入不是它的。记进日志，0.12 读这份日志时折叠出来同样是空的。
pub(crate) fn clear_inherited(prefix: &[ftai_session::Event]) -> Vec<ftai_session::Event> {
    let mut inbox = Inbox::fold(prefix);
    let mut events = Vec::new();
    for target in [Target::NextStep, Target::NextTurn] {
        while let Some((data, _)) = inbox.splice(target, 0, 1, Vec::new(), true) {
            inbox.apply(&data);
            events.push(ftai_session::Event::new("agent/inbox/spliced", data));
        }
    }
    events
}

/// 用户消息是不是界面这次发送的（来源里的 rpcId）。
pub fn is_request(message: &Value, request_id: &str) -> bool {
    message["source"]["kind"] == "user" && message["source"]["rpcId"] == request_id
}

#[cfg(test)]
mod tests {
    use super::*;

    fn message(id: &str) -> Value {
        json!({ "content": [], "source": { "kind": "user", "rpcId": format!("r-{id}") }, "role": "user", "id": id })
    }

    #[test]
    fn splices_follow_0_12() {
        let mut inbox = Inbox::default();
        let (insert, removed) = inbox
            .splice(Target::NextTurn, 0, 0, vec![message("a")], true)
            .unwrap();
        assert!(removed.is_empty());
        assert_eq!(
            insert,
            json!({ "target": "next-turn", "start": 0, "inserted": [message("a")] })
        );
        inbox.apply(&insert);
        inbox.apply(
            &inbox
                .splice(Target::NextTurn, 1, 0, vec![message("b")], true)
                .unwrap()
                .0,
        );
        assert_eq!(inbox.locate("b"), Some((Target::NextTurn, 1)));
        assert!(inbox.has_request("r-a"));
        // 认领：不记 outcome
        let (claim, claimed) = inbox.splice(Target::NextTurn, 0, 1, vec![], false).unwrap();
        assert_eq!(
            claim,
            json!({ "target": "next-turn", "start": 0, "removedCount": 1, "inserted": [] })
        );
        assert_eq!(claimed, vec![message("a")]);
        // 删除：记 canceled
        let (remove, _) = inbox.splice(Target::NextTurn, 1, 1, vec![], true).unwrap();
        assert_eq!(remove["outcome"], "canceled");
        // 空的改动不记
        assert!(inbox.splice(Target::NextStep, 0, 5, vec![], true).is_none());
    }
}
