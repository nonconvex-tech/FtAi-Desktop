//! 网络变化自动重试：操作系统发生 network change 事件时，自动续跑满足条件的失败对话。
//!
//! 触发条件（全部满足才自动重试，且针对同一次原始失败最多自动重试 1 次）：
//! 1. 顶层非归档对话（排除子 agent、已归档会话以及不可编辑的外部应用会话）；
//! 2. 最近一轮以网络错误结束（`TRANSPORT`、`TIMEOUT`、`STREAM_CLOSED`），且失败时间在 12 小时内、不早于会话建立时间（分叉继承的失败不重试）；
//! 3. 失败之后用户未对该对话进行过后续操作（未发新消息、未操作队列、未换模型/权限/工作目录、未手动改名/压缩/操作 Goal，且会话当前空闲、无待处理输入与暂存文件）；
//! 4. 这次失败本身不是由网络自动重试发起的轮次（通过会话日志里的可忽略事件 `plugin:ftai/network-auto-retry` 持久化记录，跨宿主重启与空闲卸载仍保持「最多一次」语义）；
//! 5. 模型可见历史末尾为 `user/message` 或 `tool/result`，且会话所选模型路由当前可用（路由不可用时不浪费这次重试机会）。

use std::sync::Arc;
use std::sync::atomic::Ordering;

use ftai_session::{Event, Header, now_millis};

use crate::engine::Engine;

/// 持久化在会话日志里的自动重试标记（`ignorable: true`，不影响模型上下文与旧版/外部读取方）。
pub const NETWORK_AUTO_RETRY_EVENT: &str = "plugin:ftai/network-auto-retry";

/// 允许自动重试的最大失败时间窗口：12 小时。
pub const NETWORK_RETRY_WINDOW_MS: u64 = 12 * 60 * 60 * 1000;

/// 视为网络错误的失败错误码集合（与界面 `chat-error.ts` 的 connection / timeout 分类保持一致）。
pub const NETWORK_ERROR_CODES: &[&str] = &["TRANSPORT", "TIMEOUT", "STREAM_CLOSED"];

/// 判断错误码是否属于网络错误。
pub fn is_network_error_code(code: &str) -> bool {
    NETWORK_ERROR_CODES.contains(&code)
}

/// 一条当前可由网络变化自动重试的失败记录。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RetryableNetworkFailure {
    /// 失败的轮次号。
    pub turn: u64,
    /// `turn/end` 记录的失败时间戳（Unix 毫秒）。
    pub failed_at: u64,
    /// 导致失败的网络错误码。
    pub error_code: String,
}

/// 会话日志上关于网络失败与自动重试资格的增量折叠状态（会话目录索引与写入前复核共用同一套判定）。
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct NetworkFailureState {
    /// 最近一次由网络变化自动重试发起的轮次号；该轮次即使再次因网络错误失败也不再自动重试。
    last_auto_retry_turn: Option<u64>,
    /// 当前待自动重试的网络失败；发生任意用户后续操作、新轮次或非网络错误结局后清零。
    pending: Option<RetryableNetworkFailure>,
}

impl NetworkFailureState {
    /// 从完整事件列表折叠状态。
    pub fn of(events: &[Event]) -> Self {
        let mut state = Self::default();
        for event in events {
            state.apply(event);
        }
        state
    }

    /// 折入一条事件，更新当前失败与自动重试资格状态。
    pub fn apply(&mut self, event: &Event) {
        match event.kind.as_str() {
            NETWORK_AUTO_RETRY_EVENT => {
                self.last_auto_retry_turn = event.data["retryTurn"].as_u64();
                self.pending = None;
            }
            "turn/end" => {
                let turn = event.data["turn"].as_u64().unwrap_or(0);
                let reason = &event.data["reason"];
                let code = (reason["kind"] == "error")
                    .then(|| reason["error"]["code"].as_str())
                    .flatten();
                match code {
                    Some(code)
                        if is_network_error_code(code)
                            && self.last_auto_retry_turn != Some(turn) =>
                    {
                        self.pending = Some(RetryableNetworkFailure {
                            turn,
                            failed_at: event.time,
                            error_code: code.to_owned(),
                        });
                    }
                    _ => {
                        self.pending = None;
                    }
                }
            }
            _ if is_user_operation_after_failure(event) => {
                self.pending = None;
            }
            _ => {}
        }
    }

    /// 校验在 `now_ms` 时刻、窗口 `window_ms` 内是否具备自动重试资格。
    pub fn eligible(
        &self,
        header: &Header,
        now_ms: u64,
        window_ms: u64,
    ) -> Option<&RetryableNetworkFailure> {
        // 仅对顶层对话生效，排除子 agent 会话。
        if header.origin.is_some() {
            return None;
        }
        let failure = self.pending.as_ref()?;
        // 分叉继承来的历史失败早于当前会话建立时间，不对其自动重试。
        if failure.failed_at < header.created_at {
            return None;
        }
        if now_ms.saturating_sub(failure.failed_at) > window_ms {
            return None;
        }
        Some(failure)
    }
}

/// 判断事件是否代表用户在失败之后对对话做过后续操作（系统异步补写的回退/模型标题与变更产物不算用户操作）。
pub fn is_user_operation_after_failure(event: &Event) -> bool {
    match event.kind.as_str() {
        "turn/start"
        | "agent/inbox/spliced"
        | crate::wake::STATE
        | "model/selection"
        | "permission/preset"
        | "approval/policy"
        | "compaction/start"
        | "goal/change"
        | "working-directory/change"
        | crate::orchestrator::SELECTION_EVENT
        | NETWORK_AUTO_RETRY_EVENT => true,
        // 仅用户手动改名算后续操作；自动生成的回退标题或模型标题不阻止自动重试。
        "session/title" => event.data["source"]["kind"] == "user",
        _ => false,
    }
}

/// 校验会话当前模型可见历史（surface）是否可以直接续跑模型请求（末尾必须为用户消息或工具结果）。
pub fn has_retryable_surface(events: &[Event]) -> bool {
    let surface = crate::context::surface(events);
    let Some(&last_index) = surface.last() else {
        return false;
    };
    matches!(
        events[last_index].kind.as_str(),
        "user/message" | "tool/result"
    )
}

/// 响应操作系统网络变化事件：扫描并自动重试 12 小时内符合条件的失败对话，返回已触发重试的会话 id 列表。
pub async fn retry_network_failed_sessions(engine: &Arc<Engine>) -> Vec<String> {
    retry_network_failed_sessions_at(engine, now_millis(), NETWORK_RETRY_WINDOW_MS).await
}

/// 按指定当前时刻与时间窗口执行网络失败自动重试（便于测试精确控制时间边界）。
pub async fn retry_network_failed_sessions_at(
    engine: &Arc<Engine>,
    now_ms: u64,
    window_ms: u64,
) -> Vec<String> {
    if engine.exiting.load(Ordering::Relaxed) {
        return Vec::new();
    }
    // 借目录增量扫描磁盘找出候选会话，避免每次网络变化全量读取所有历史日志。
    let candidates = match tokio::task::spawn_blocking({
        let engine = engine.clone();
        move || engine.network_retry_candidates(now_ms, window_ms)
    })
    .await
    {
        Ok(candidates) => candidates,
        Err(error) => {
            tracing::warn!("network auto-retry candidate scan failed: {error}");
            return Vec::new();
        }
    };

    let mut retried = Vec::new();
    for session_id in candidates {
        if engine.exiting.load(Ordering::Relaxed) {
            break;
        }
        if try_retry_session(engine, &session_id, now_ms, window_ms).await {
            retried.push(session_id);
        }
    }
    retried
}

async fn try_retry_session(
    engine: &Arc<Engine>,
    session_id: &str,
    now_ms: u64,
    window_ms: u64,
) -> bool {
    if crate::archive::is_archived(engine, session_id) {
        return false;
    }
    let session = match engine.session(session_id) {
        Ok(Some(session)) => session,
        Ok(None) => return false,
        Err(error) => {
            tracing::warn!(
                session = session_id,
                "network auto-retry skipped unreadable session: {error:#}"
            );
            return false;
        }
    };
    if let Err(error) = engine.presets.ensure_available(&session) {
        tracing::debug!(
            session = session_id,
            "network auto-retry skipped session with unavailable preset: {error:#}"
        );
        return false;
    }
    // 先确认模型路由可用，避免冷启动或未登录状态下白白消耗掉唯一一次自动重试机会。
    let proposal = engine.request_proposal(&session);
    if proposal.provider.is_empty() || proposal.model.is_empty() {
        return false;
    }
    engine.await_routes(Some(&proposal.provider)).await;
    if engine
        .ensure_model(&proposal.provider, &proposal.model)
        .is_err()
    {
        tracing::debug!(
            session = session_id,
            provider = %proposal.provider,
            model = %proposal.model,
            "network auto-retry skipped session because model route is unavailable"
        );
        return false;
    }
    if engine.exiting.load(Ordering::Relaxed) || crate::archive::is_archived(engine, session_id) {
        return false;
    }
    if let Err(error) = engine.open_for_writing(&session) {
        tracing::warn!(
            session = session_id,
            "network auto-retry could not open session for writing: {error:#}"
        );
        return false;
    }
    // 在会话锁内做最终原子校验并置位运行状态，避免与并发的用户发送、取消或队列操作产生竞态。
    let Some(failure) = session.start_network_retry(now_ms, window_ms) else {
        return false;
    };
    tracing::info!(
        session = session_id,
        failed_turn = failure.turn,
        error_code = %failure.error_code,
        "auto-retrying session after OS network change"
    );
    engine.catalog_changed();
    tokio::spawn(engine.clone().drive(session));
    true
}

#[cfg(test)]
mod tests {
    use ftai_session::{Event, Header};
    use serde_json::json;

    use super::{
        NETWORK_AUTO_RETRY_EVENT, NETWORK_RETRY_WINDOW_MS, NetworkFailureState,
        RetryableNetworkFailure, has_retryable_surface, is_network_error_code,
    };

    fn ev(seq: u64, time: u64, kind: &str, data: serde_json::Value) -> Event {
        Event {
            kind: kind.to_owned(),
            seq,
            time,
            data,
            ignorable: kind.starts_with("plugin:"),
            source_event_seqs: Vec::new(),
            surface_op: None,
        }
    }

    fn surface_ev(seq: u64, time: u64, kind: &str, data: serde_json::Value) -> Event {
        Event {
            surface_op: Some(ftai_session::SurfaceOp::Append),
            ..ev(seq, time, kind, data)
        }
    }

    #[test]
    fn recognizes_only_network_error_codes() {
        assert!(is_network_error_code("TRANSPORT"));
        assert!(is_network_error_code("TIMEOUT"));
        assert!(is_network_error_code("STREAM_CLOSED"));
        assert!(!is_network_error_code("SERVER"));
        assert!(!is_network_error_code("RATE_LIMIT"));
        assert!(!is_network_error_code("AUTH"));
        assert!(!is_network_error_code("INVALID_REQUEST"));
    }

    #[test]
    fn fold_tracks_eligibility_window_user_ops_and_single_retry_limit() {
        let header = Header::new("s-1", 1_000, None);
        let failed_at = 2_000;
        let events = vec![
            ev(0, 1_500, "turn/start", json!({ "turn": 1 })),
            ev(
                1,
                failed_at,
                "turn/end",
                json!({
                    "turn": 1,
                    "reason": { "kind": "error", "error": { "code": "TRANSPORT", "message": "network error" } }
                }),
            ),
            // 自动生成的标题不算用户操作，不影响重试资格。
            ev(
                2,
                failed_at + 100,
                "session/title",
                json!({ "title": "Hello", "source": { "kind": "fallback" } }),
            ),
        ];
        let state = NetworkFailureState::of(&events);
        assert_eq!(
            state.eligible(&header, failed_at + 1_000, NETWORK_RETRY_WINDOW_MS),
            Some(&RetryableNetworkFailure {
                turn: 1,
                failed_at,
                error_code: "TRANSPORT".to_owned(),
            })
        );
        // 刚好在 12 小时边界上允许，超出 1 毫秒则不再符合。
        assert!(
            state
                .eligible(
                    &header,
                    failed_at + NETWORK_RETRY_WINDOW_MS,
                    NETWORK_RETRY_WINDOW_MS
                )
                .is_some()
        );
        assert!(
            state
                .eligible(
                    &header,
                    failed_at + NETWORK_RETRY_WINDOW_MS + 1,
                    NETWORK_RETRY_WINDOW_MS
                )
                .is_none()
        );

        // 用户手动操作（如改模型或手动改名）之后，不再符合自动重试条件。
        let mut after_model_change = state.clone();
        after_model_change.apply(&ev(
            3,
            failed_at + 500,
            "model/selection",
            json!({ "provider": "p", "model": "m" }),
        ));
        assert!(
            after_model_change
                .eligible(&header, failed_at + 1_000, NETWORK_RETRY_WINDOW_MS)
                .is_none()
        );

        let mut after_user_rename = state.clone();
        after_user_rename.apply(&ev(
            3,
            failed_at + 500,
            "session/title",
            json!({ "title": "Renamed", "source": { "kind": "user" } }),
        ));
        assert!(
            after_user_rename
                .eligible(&header, failed_at + 1_000, NETWORK_RETRY_WINDOW_MS)
                .is_none()
        );

        // 自动重试发起了 turn 2，即使 turn 2 仍因网络错误失败，也不再允许二次自动重试。
        let mut after_retry = state.clone();
        after_retry.apply(&ev(
            3,
            failed_at + 1_000,
            NETWORK_AUTO_RETRY_EVENT,
            json!({ "failedTurn": 1, "retryTurn": 2, "errorCode": "TRANSPORT" }),
        ));
        after_retry.apply(&ev(
            4,
            failed_at + 1_000,
            "turn/start",
            json!({ "turn": 2 }),
        ));
        after_retry.apply(&ev(
            5,
            failed_at + 2_000,
            "turn/end",
            json!({
                "turn": 2,
                "reason": { "kind": "error", "error": { "code": "TRANSPORT", "message": "still offline" } }
            }),
        ));
        assert!(
            after_retry
                .eligible(&header, failed_at + 3_000, NETWORK_RETRY_WINDOW_MS)
                .is_none()
        );

        // 之后用户发起全新 turn 3 并因网络错误失败，turn 3 重新获得一次自动重试机会。
        after_retry.apply(&ev(
            6,
            failed_at + 4_000,
            "turn/start",
            json!({ "turn": 3 }),
        ));
        after_retry.apply(&ev(
            7,
            failed_at + 5_000,
            "turn/end",
            json!({
                "turn": 3,
                "reason": { "kind": "error", "error": { "code": "TIMEOUT", "message": "timed out" } }
            }),
        ));
        assert_eq!(
            after_retry.eligible(&header, failed_at + 6_000, NETWORK_RETRY_WINDOW_MS),
            Some(&RetryableNetworkFailure {
                turn: 3,
                failed_at: failed_at + 5_000,
                error_code: "TIMEOUT".to_owned(),
            })
        );
    }

    #[test]
    fn excludes_subagent_and_inherited_fork_failures() {
        let mut subagent = Header::new("sub-1", 1_000, None);
        subagent.origin = Some("subagent".to_owned());
        let events = vec![ev(
            0,
            2_000,
            "turn/end",
            json!({
                "turn": 1,
                "reason": { "kind": "error", "error": { "code": "TRANSPORT", "message": "err" } }
            }),
        )];
        let state = NetworkFailureState::of(&events);
        assert!(
            state
                .eligible(&subagent, 3_000, NETWORK_RETRY_WINDOW_MS)
                .is_none()
        );

        // 分叉会话的 created_at 晚于继承来的失败时间，不重试继承的失败。
        let forked = Header::new("fork-1", 5_000, None);
        assert!(
            state
                .eligible(&forked, 6_000, NETWORK_RETRY_WINDOW_MS)
                .is_none()
        );
    }

    #[test]
    fn checks_surface_tail_before_retrying() {
        assert!(!has_retryable_surface(&[]));
        let user_tail = vec![surface_ev(
            0,
            1_000,
            "user/message",
            json!({ "role": "user", "content": [{ "type": "text", "text": "hi" }] }),
        )];
        assert!(has_retryable_surface(&user_tail));

        let tool_tail = vec![
            surface_ev(
                0,
                1_000,
                "user/message",
                json!({ "role": "user", "content": [{ "type": "text", "text": "hi" }] }),
            ),
            surface_ev(
                1,
                1_100,
                "assistant/message",
                json!({ "message": { "role": "assistant", "content": [{ "type": "tool-call", "id": "c1", "name": "read", "arguments": "{}" }] } }),
            ),
            surface_ev(
                2,
                1_200,
                "tool/result",
                json!({ "message": { "role": "tool", "toolCallId": "c1", "content": [{ "type": "text", "text": "ok" }] } }),
            ),
        ];
        assert!(has_retryable_surface(&tool_tail));

        let assistant_tail = vec![
            surface_ev(
                0,
                1_000,
                "user/message",
                json!({ "role": "user", "content": [{ "type": "text", "text": "hi" }] }),
            ),
            surface_ev(
                1,
                1_100,
                "assistant/message",
                json!({ "message": { "role": "assistant", "content": [{ "type": "text", "text": "done" }] } }),
            ),
        ];
        assert!(!has_retryable_surface(&assistant_tail));
    }
}
