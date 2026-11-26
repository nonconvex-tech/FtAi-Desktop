//! 要用户决定的请求：审批一次工具调用、回答模型或插件的提问。请求推给订阅了 `interactions.watch` 的界面，审批等它经
//! `approval.respond` 答复，提问等它经 `question.answer` 回答或关掉。没有界面订阅时立即返回「没人应答」（同 0.12
//! 的瀑布没有应答者）。答复之后，以及等待的一方被丢掉（轮次取消）时，通知全部界面撤回卡片。宿主没有客户端连着时（分级离开
//! Attended，见 ftai_ext::presence）同样按没人应答：还在等的收尾，之后的不推给界面（[`Interactions::set_attended`]）。

use std::collections::{HashMap, HashSet};
use std::sync::Mutex;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};

use serde::Serialize;
use tokio::sync::{mpsc, oneshot};

/// 审批结论，取值与 0.12 的 `approval/decided` 相同。
pub use ftai_ext::ApprovalOutcome as Outcome;
/// 问题与回答的形状在扩展点表里（插件也用）。
pub use ftai_ext::{Answer, Question, QuestionOption};

/// 一次提问的结局。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Asked {
    Answered(Vec<Answer>),
    /// 用户关掉了提问。
    Dismissed,
    /// 没有界面在应答。
    Unavailable,
}

/// `interactions.watch` 的推送。
#[derive(Debug, Clone, Serialize)]
#[serde(tag = "type", rename_all = "kebab-case")]
pub enum InteractionItem {
    #[serde(rename_all = "camelCase")]
    Approval {
        id: String,
        session_id: String,
        tool_name: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        call_id: Option<String>,
        /// 要批准的那次调用的参数原文，卡片据此显示内容。
        #[serde(skip_serializing_if = "Option::is_none")]
        arguments: Option<String>,
        /// 申请方给的原因（如提权的理由、浏览器要进的站点）。
        #[serde(skip_serializing_if = "Option::is_none")]
        reason: Option<String>,
        /// 给界面的多语言说明（0.12 的 displayReason，`{en, zh}`），不落盘。
        #[serde(skip_serializing_if = "Option::is_none")]
        display_reason: Option<serde_json::Value>,
        /// 想代答、但没有「代答审批」授权的插件（包名）：卡上写明它建议批准，桌面端可以在卡上给它授权
        /// （docs/rust-host/plugin-capabilities.md）。
        #[serde(skip_serializing_if = "Option::is_none")]
        suggested_by: Option<String>,
    },
    #[serde(rename_all = "camelCase")]
    Question {
        id: String,
        session_id: String,
        call_id: String,
        questions: Vec<Question>,
        /// 不是模型的工具调用发起的（插件的 `ctx.userQuestions.ask`）：可能不在进行中的一轮里，界面没有流式消息可挂时也要显示。
        #[serde(skip_serializing_if = "std::ops::Not::not")]
        standalone: bool,
    },
    Resolved {
        id: String,
    },
}

/// 等着的一方：审批等结论，提问等结局。
enum Reply {
    Approval(oneshot::Sender<Outcome>),
    Question(oneshot::Sender<Asked>),
}

struct Pending {
    request: InteractionItem,
    reply: Reply,
}

#[derive(Default)]
pub struct Interactions {
    next: AtomicU64,
    pending: Mutex<HashMap<String, Pending>>,
    watchers: Mutex<Vec<mpsc::UnboundedSender<InteractionItem>>>,
    /// 宿主没有客户端连着（[`Interactions::set_attended`]）。默认有：没有分级的组合（测试）照旧看有没有界面订阅。
    unattended: AtomicBool,
    /// 经 `approval/request` 想代答、但没有授权的插件，按（会话，工具调用）记下，弹卡时取出（[`Interactions::suggest`]）。
    suggestions: Mutex<HashMap<(String, String), String>>,
}

/// 等待中的请求被丢掉时撤回：从挂起表里删掉，并通知界面撤掉卡片。
struct Withdraw<'a> {
    interactions: &'a Interactions,
    id: String,
}

impl Drop for Withdraw<'_> {
    fn drop(&mut self) {
        if self
            .interactions
            .pending
            .lock()
            .unwrap()
            .remove(&self.id)
            .is_some()
        {
            self.interactions.broadcast(InteractionItem::Resolved {
                id: self.id.clone(),
            });
        }
    }
}

impl Interactions {
    /// 订阅请求：先给出正在等待的，再给出之后的。
    pub fn watch(&self) -> mpsc::UnboundedReceiver<InteractionItem> {
        let (sender, receiver) = mpsc::unbounded_channel();
        for pending in self.pending.lock().unwrap().values() {
            let _ = sender.send(pending.request.clone());
        }
        self.watchers.lock().unwrap().push(sender);
        receiver
    }

    /// 列出指定会话此刻仍在等待答复的审批与提问请求（供远端端中途进入会话时补发卡片）。
    pub fn pending_for_session(&self, session_id: &str) -> Vec<InteractionItem> {
        self.pending
            .lock()
            .unwrap()
            .values()
            .filter_map(|pending| match &pending.request {
                InteractionItem::Approval { session_id: s, .. }
                | InteractionItem::Question { session_id: s, .. }
                    if s == session_id =>
                {
                    Some(pending.request.clone())
                }
                _ => None,
            })
            .collect()
    }

    fn broadcast(&self, item: InteractionItem) -> bool {
        let mut watchers = self.watchers.lock().unwrap();
        watchers.retain(|watcher| !watcher.is_closed());
        for watcher in watchers.iter() {
            let _ = watcher.send(item.clone());
        }
        !watchers.is_empty()
    }

    /// 登记一个请求并推给界面，等到答复。没有界面订阅时返回 None；挂起表里的发送端没有答复就被丢掉时（宿主退出）
    /// 返回 `Some(None)`。
    async fn request<T>(
        &self,
        kind: &str,
        request: impl FnOnce(String) -> InteractionItem,
        reply: fn(oneshot::Sender<T>) -> Reply,
    ) -> Option<Option<T>> {
        let id = format!("{kind}-{}", self.next.fetch_add(1, Ordering::Relaxed) + 1);
        let request = request(id.clone());
        let (sender, answered) = oneshot::channel();
        {
            // 与 set_attended 在同一把锁下核对：客户端刚走时，渲染进程的连接可能还没断，请求推给它就没人答了
            let mut pending = self.pending.lock().unwrap();
            if self.unattended.load(Ordering::SeqCst) {
                return None;
            }
            pending.insert(
                id.clone(),
                Pending {
                    request: request.clone(),
                    reply: reply(sender),
                },
            );
        }
        let guard = Withdraw {
            interactions: self,
            id,
        };
        if !self.broadcast(request) {
            return None;
        }
        let answer = answered.await.ok();
        drop(guard);
        Some(answer)
    }

    /// 记下想代答、但没有授权的插件（插件宿主合并 `approval/request` 的结论时调用）：这次调用弹卡时写明它建议批准。
    pub fn suggest(&self, session_id: &str, call_id: &str, plugin: &str) {
        self.suggestions.lock().unwrap().insert(
            (session_id.to_owned(), call_id.to_owned()),
            plugin.to_owned(),
        );
    }

    pub(crate) fn forget_suggestion(&self, session_id: &str, call_id: &str) {
        self.suggestions
            .lock()
            .unwrap()
            .remove(&(session_id.to_owned(), call_id.to_owned()));
    }

    /// 请用户审批一次，等到答复。
    pub(crate) async fn approve(&self, request: &crate::approval::ApprovalRequest) -> Outcome {
        let suggested_by = request.suggested_by.clone().or_else(|| {
            let call_id = request.call_id.as_deref()?;
            self.suggestions
                .lock()
                .unwrap()
                .remove(&(request.session_id.clone(), call_id.to_owned()))
        });
        let request = |id| InteractionItem::Approval {
            id,
            session_id: request.session_id.clone(),
            tool_name: request.tool_name.clone(),
            call_id: request.call_id.clone(),
            arguments: request.arguments.clone(),
            reason: request.reason.clone(),
            display_reason: request.display_reason.clone(),
            suggested_by,
        };
        match self.request("approval", request, Reply::Approval).await {
            None => Outcome::Unavailable,
            Some(answer) => answer.unwrap_or(Outcome::Cancelled),
        }
    }

    /// 向用户提问，等到回答或关掉。这一轮被取消（用户停止、宿主退出）时等待的一方被丢掉，提问随之撤回。
    pub async fn ask(&self, session_id: &str, call_id: &str, questions: Vec<Question>) -> Asked {
        self.question(session_id, call_id, questions, false).await
    }

    /// 同 [`Interactions::ask`]，提问不是模型的工具调用发起的（见 [`InteractionItem::Question`] 的 `standalone`）。
    pub(crate) async fn ask_standalone(
        &self,
        session_id: &str,
        call_id: &str,
        questions: Vec<Question>,
    ) -> Asked {
        self.question(session_id, call_id, questions, true).await
    }

    async fn question(
        &self,
        session_id: &str,
        call_id: &str,
        questions: Vec<Question>,
        standalone: bool,
    ) -> Asked {
        let request = |id| InteractionItem::Question {
            id,
            session_id: session_id.to_owned(),
            call_id: call_id.to_owned(),
            questions,
            standalone,
        };
        match self.request("question", request, Reply::Question).await {
            None => Asked::Unavailable,
            Some(Some(asked)) => asked,
            Some(None) => Asked::Dismissed,
        }
    }

    /// 界面的审批答复；请求已经撤回、答过或不是审批时返回 false。
    pub fn respond(&self, id: &str, outcome: Outcome) -> bool {
        match self.take(id, |reply| matches!(reply, Reply::Approval(_))) {
            Some(Reply::Approval(sender)) => sender.send(outcome).is_ok(),
            _ => false,
        }
    }

    /// 界面对提问的回答，`None` 是用户关掉了提问；请求已经撤回、答过或不是提问时返回 false。
    pub fn answer(&self, id: &str, answers: Option<Vec<Answer>>) -> bool {
        match self.take(id, |reply| matches!(reply, Reply::Question(_))) {
            Some(Reply::Question(sender)) => sender
                .send(answers.map_or(Asked::Dismissed, Asked::Answered))
                .is_ok(),
            _ => false,
        }
    }

    /// 按会话与调用回答一个正在等待的提问（插件的 `userQuestions.answer`）：这个提问不在等了时为 `Ok(false)`；回答没有逐个对应每个
    /// 问题时报错（同 0.12 的 `BAD_ANSWER`），提问留着。
    pub(crate) fn answer_call(
        &self,
        session_id: &str,
        call_id: &str,
        answers: Vec<Answer>,
    ) -> Result<bool, String> {
        let found =
            self.pending
                .lock()
                .unwrap()
                .iter()
                .find_map(|(id, entry)| match &entry.request {
                    InteractionItem::Question {
                        session_id: session,
                        call_id: call,
                        questions,
                        ..
                    } if session == session_id && call == call_id => {
                        Some((id.clone(), questions.clone()))
                    }
                    _ => None,
                });
        let Some((id, questions)) = found else {
            return Ok(false);
        };
        let answered: HashSet<&str> = answers.iter().map(|answer| answer.id.as_str()).collect();
        if answered.len() != answers.len()
            || answers.len() != questions.len()
            || !questions
                .iter()
                .all(|question| answered.contains(question.id.as_str()))
        {
            return Err(format!(
                "the answer batch for {call_id} must name each of its {} questions exactly once",
                questions.len()
            ));
        }
        Ok(self.answer(&id, Some(answers)))
    }

    /// 宿主有没有客户端连着（ftai_ext::presence 的 Attended）。都走了（桌面端退出）就没有界面会来答：还在等的审批与提问
    /// 一律按没人应答收尾（审批得到 `unavailable`，照没有界面时的规则走：拒绝，除非插件代答；提问得到没人回答），通知界面撤掉
    /// 卡片；之后的请求也不再推给界面，即使渲染进程的连接还没断开。有客户端连上后照常看此刻有没有界面在订阅。
    pub fn set_attended(&self, attended: bool) {
        let released: Vec<(String, Reply)> = {
            let mut pending = self.pending.lock().unwrap();
            self.unattended.store(!attended, Ordering::SeqCst);
            if attended {
                return;
            }
            pending
                .drain()
                .map(|(id, entry)| (id, entry.reply))
                .collect()
        };
        for (id, reply) in released {
            match reply {
                Reply::Approval(sender) => {
                    let _ = sender.send(Outcome::Unavailable);
                }
                Reply::Question(sender) => {
                    let _ = sender.send(Asked::Unavailable);
                }
            }
            self.broadcast(InteractionItem::Resolved { id });
        }
    }

    /// 取出种类相符的挂起请求；种类不符的留在表里，免得答错了类型的界面把请求弄丢。取走了就通知全部界面撤掉卡片：
    /// 一处答了（如手机），别处（桌面）的卡片也要撤；等待的一方恰好同时被丢掉、结论没交出去时同样撤，挂起表里已经没有它了。
    fn take(&self, id: &str, fits: fn(&Reply) -> bool) -> Option<Reply> {
        let reply = {
            let mut pending = self.pending.lock().unwrap();
            if !pending.get(id).is_some_and(|entry| fits(&entry.reply)) {
                return None;
            }
            pending.remove(id).map(|entry| entry.reply)
        };
        self.broadcast(InteractionItem::Resolved { id: id.to_owned() });
        reply
    }
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use super::*;

    fn approval(call_id: &str, arguments: &str) -> crate::approval::ApprovalRequest {
        crate::approval::ApprovalRequest {
            session_id: "s".into(),
            tool_name: "bash".into(),
            call_id: Some(call_id.into()),
            arguments: Some(arguments.into()),
            ..Default::default()
        }
    }

    fn question(id: &str) -> Question {
        Question {
            id: id.into(),
            question: "Which one?".into(),
            detail: None,
            header: None,
            options: Some(vec![QuestionOption {
                label: "A".into(),
                description: None,
            }]),
            multi_select: None,
            intent: None,
        }
    }

    #[tokio::test]
    async fn without_watchers_requests_are_unavailable() {
        let interactions = Interactions::default();
        assert_eq!(
            interactions.approve(&approval("c1", "{}")).await,
            Outcome::Unavailable
        );
        assert_eq!(
            interactions.ask("s", "c2", vec![question("q")]).await,
            Asked::Unavailable
        );
        assert!(interactions.pending.lock().unwrap().is_empty());
    }

    /// 客户端都走了：等着的审批得到 unavailable、提问得到没人回答，卡片撤回；界面的订阅还没断开，之后的请求也不推给它。
    /// 有客户端连上后照常推给界面。
    #[tokio::test]
    async fn without_clients_requests_are_unavailable_even_if_a_watcher_lingers() {
        let interactions = Arc::new(Interactions::default());
        let mut watch = interactions.watch();
        let approving = tokio::spawn({
            let interactions = interactions.clone();
            async move { interactions.approve(&approval("c1", "{}")).await }
        });
        let asking = tokio::spawn({
            let interactions = interactions.clone();
            async move { interactions.ask("s", "c2", vec![question("q")]).await }
        });
        for _ in 0..2 {
            watch.recv().await.unwrap();
        }
        interactions.set_attended(false);
        assert_eq!(approving.await.unwrap(), Outcome::Unavailable);
        assert_eq!(asking.await.unwrap(), Asked::Unavailable);
        assert!(interactions.pending.lock().unwrap().is_empty());
        let mut resolved = 0;
        while let Ok(item) = watch.try_recv() {
            resolved += usize::from(matches!(item, InteractionItem::Resolved { .. }));
        }
        assert_eq!(resolved, 2);
        // 订阅还在，但没有客户端：立即没人应答，不推给界面
        assert_eq!(
            interactions.approve(&approval("c3", "{}")).await,
            Outcome::Unavailable
        );
        assert!(watch.try_recv().is_err());
        // 有客户端连上：照常推给界面
        interactions.set_attended(true);
        let again = tokio::spawn({
            let interactions = interactions.clone();
            async move { interactions.approve(&approval("c4", "{}")).await }
        });
        let InteractionItem::Approval { id, .. } = watch.recv().await.unwrap() else {
            panic!("expected approval")
        };
        assert!(interactions.respond(&id, Outcome::AllowedOnce));
        assert_eq!(again.await.unwrap(), Outcome::AllowedOnce);
    }

    #[tokio::test]
    async fn watcher_answers_and_dropped_requests_are_withdrawn() {
        let interactions = Arc::new(Interactions::default());
        let mut watch = interactions.watch();
        let asking = tokio::spawn({
            let interactions = interactions.clone();
            async move {
                interactions
                    .approve(&approval("c1", "{\"command\":\"ls\"}"))
                    .await
            }
        });
        let InteractionItem::Approval { id, call_id, .. } = watch.recv().await.unwrap() else {
            panic!("expected approval")
        };
        assert_eq!(call_id.as_deref(), Some("c1"));
        assert!(!interactions.answer(&id, None), "not a question");
        assert!(interactions.respond(&id, Outcome::AllowedOnce));
        assert_eq!(asking.await.unwrap(), Outcome::AllowedOnce);
        assert!(
            !interactions.respond(&id, Outcome::Rejected),
            "already answered"
        );
        assert!(matches!(
            watch.recv().await,
            Some(InteractionItem::Resolved { .. })
        ));

        // 轮次取消：等待的一方被中止，卡片撤回
        let asking = tokio::spawn({
            let interactions = interactions.clone();
            async move { interactions.approve(&approval("c2", "{}")).await }
        });
        let InteractionItem::Approval { id, .. } = watch.recv().await.unwrap() else {
            panic!("expected approval")
        };
        asking.abort();
        let _ = asking.await;
        let InteractionItem::Resolved { id: withdrawn } = watch.recv().await.unwrap() else {
            panic!("expected withdrawal")
        };
        assert_eq!(withdrawn, id);
    }

    #[tokio::test]
    async fn questions_are_answered_or_dismissed_and_replayed_to_late_watchers() {
        let interactions = Arc::new(Interactions::default());
        let mut first = interactions.watch();
        let ask = |call: &'static str| {
            let interactions = interactions.clone();
            tokio::spawn(async move { interactions.ask("s", call, vec![question("q")]).await })
        };

        let answering = ask("c1");
        assert!(matches!(
            first.recv().await,
            Some(InteractionItem::Question { .. })
        ));
        // 后订阅的界面（重新连上的窗口）也拿到正在等的提问
        let mut late = interactions.watch();
        let Some(InteractionItem::Question {
            id,
            call_id,
            questions,
            ..
        }) = late.recv().await
        else {
            panic!("expected question")
        };
        assert_eq!((call_id.as_str(), questions.len()), ("c1", 1));
        assert!(
            !interactions.respond(&id, Outcome::AllowedOnce),
            "not an approval"
        );
        let answers = vec![Answer {
            id: "q".into(),
            selected: vec!["A".into()],
            custom: Some("more".into()),
        }];
        assert!(interactions.answer(&id, Some(answers.clone())));
        assert_eq!(answering.await.unwrap(), Asked::Answered(answers));
        assert!(matches!(
            late.recv().await,
            Some(InteractionItem::Resolved { .. })
        ));

        let dismissing = ask("c2");
        let InteractionItem::Question { id, .. } = late.recv().await.unwrap() else {
            panic!("expected question")
        };
        assert!(interactions.answer(&id, None));
        assert_eq!(dismissing.await.unwrap(), Asked::Dismissed);
        assert!(interactions.pending.lock().unwrap().is_empty());
    }

    /// 按会话与调用回答：回答要逐个对应每个问题，不对时提问留着；不在等的提问是 false。卡片知道提问是不是插件发起的。
    #[tokio::test]
    async fn plugins_answer_a_waiting_question_by_its_call() {
        let interactions = Arc::new(Interactions::default());
        let mut watch = interactions.watch();
        let asking = tokio::spawn({
            let interactions = interactions.clone();
            async move {
                interactions
                    .ask_standalone("s", "c1", vec![question("q"), question("r")])
                    .await
            }
        });
        let Some(InteractionItem::Question { standalone, .. }) = watch.recv().await else {
            panic!("expected question")
        };
        assert!(standalone);
        assert_eq!(
            interactions.answer_call("other", "c1", Vec::new()),
            Ok(false)
        );
        assert_eq!(interactions.answer_call("s", "c2", Vec::new()), Ok(false));
        let item = |id: &str| Answer {
            id: id.into(),
            selected: vec!["A".into()],
            custom: None,
        };
        for wrong in [
            vec![item("q")],
            vec![item("q"), item("q")],
            vec![item("q"), item("x")],
        ] {
            assert!(interactions.answer_call("s", "c1", wrong).is_err());
        }
        let answers = vec![item("r"), item("q")];
        assert_eq!(
            interactions.answer_call("s", "c1", answers.clone()),
            Ok(true)
        );
        assert_eq!(asking.await.unwrap(), Asked::Answered(answers));
        assert_eq!(interactions.answer_call("s", "c1", Vec::new()), Ok(false));
    }

    /// 两个界面都订阅着：一方答复后另一方收到撤回，第二次答复返回 false。
    #[tokio::test]
    async fn answering_withdraws_the_card_from_other_watchers() {
        let interactions = Arc::new(Interactions::default());
        let mut desktop = interactions.watch();
        let mut phone = interactions.watch();

        let approving = tokio::spawn({
            let interactions = interactions.clone();
            async move { interactions.approve(&approval("c1", "{}")).await }
        });
        let Some(InteractionItem::Approval { id, .. }) = desktop.recv().await else {
            panic!("expected approval")
        };
        assert!(matches!(
            phone.recv().await,
            Some(InteractionItem::Approval { .. })
        ));
        assert!(interactions.respond(&id, Outcome::AllowedOnce));
        assert_eq!(approving.await.unwrap(), Outcome::AllowedOnce);
        let Some(InteractionItem::Resolved { id: withdrawn }) = desktop.recv().await else {
            panic!("expected withdrawal")
        };
        assert_eq!(withdrawn, id);
        assert!(!interactions.respond(&id, Outcome::Rejected));

        let asking = tokio::spawn({
            let interactions = interactions.clone();
            async move { interactions.ask("s", "c2", vec![question("q")]).await }
        });
        let Some(InteractionItem::Question { id, .. }) = desktop.recv().await else {
            panic!("expected question")
        };
        // 手机这边先看到桌面那次审批的撤回，再看到提问
        assert!(matches!(
            phone.recv().await,
            Some(InteractionItem::Resolved { .. })
        ));
        assert!(matches!(
            phone.recv().await,
            Some(InteractionItem::Question { .. })
        ));
        assert!(interactions.answer(&id, None));
        assert_eq!(asking.await.unwrap(), Asked::Dismissed);
        let Some(InteractionItem::Resolved { id: withdrawn }) = desktop.recv().await else {
            panic!("expected withdrawal")
        };
        assert_eq!(withdrawn, id);
        assert!(!interactions.answer(&id, None));
        assert!(
            desktop.try_recv().is_err(),
            "nothing more after the second answer"
        );
    }
}
