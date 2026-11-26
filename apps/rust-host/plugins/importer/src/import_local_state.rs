//! 已导入的会话与项目在旧版里存在界面一侧的状态（同 0.12 导入器的 `import-local-state.ts`）：
//! 草稿、输入历史、未读，以及置顶的项目。
//!
//! 新界面把它们存在渲染进程的偏好里，只在启动时读一次、之后整份写回，宿主这边写进去会被冲掉；所以导入器不写，只按旧数据算出来交给
//! 界面，由界面在每轮导入结束后并入自己的会话与项目 store（并过的不再并，见界面一侧）。只给已导入的：会话与项目按台账里的对应
//! 换成新 id，台账里不是完成的不给。每次调用都从旧数据重新算，不留副本。
//!
//! 字段只核对 JSON 类型，草稿里的附件、引用、审阅评论与 Skill 的内部形状由界面用自己的规则校验（它们本来就是旧界面的类型）。

use indexmap::IndexMap;
use serde_json::Value;

use crate::errors::ImportError;
use crate::ledger::Ledger;
use crate::legacy::js::to_js_string;
use crate::legacy::session_list::{read_legacy_projects, read_legacy_sessions};
use crate::legacy_files::LegacyFiles;
use crate::types::{ImportedLocalState, ImportedLocalStates, UnitStatus};

/// 非空的对象数组，原样复制；不是对象的元素丢掉。
fn records(value: Option<&Value>) -> Option<Vec<Value>> {
    let kept: Vec<Value> = value?
        .as_array()?
        .iter()
        .filter(|item| item.is_object())
        .cloned()
        .collect();
    (!kept.is_empty()).then_some(kept)
}

/// 旧会话记录里的本机状态（旧版 `Session` 的同名字段）；都没有时为 None。
pub fn local_state_of(session: &Value) -> Option<ImportedLocalState> {
    let mut state = ImportedLocalState::default();
    if let Some(draft) = session
        .get("draft")
        .and_then(Value::as_str)
        .filter(|draft| !draft.is_empty())
    {
        state.draft = Some(draft.to_owned());
    }
    if session.get("draftGoal") == Some(&Value::Bool(true)) {
        state.draft_goal = Some(true);
    }
    state.draft_attachments = records(session.get("draftAttachments"));
    state.draft_references = records(session.get("draftReferences"));
    state.draft_review_comments = records(session.get("draftReviewComments"));
    state.draft_skills = records(session.get("draftSkills"));
    let history: Vec<String> = session
        .get("promptHistory")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .filter(|entry| !entry.is_empty())
        .map(str::to_owned)
        .collect();
    if !history.is_empty() {
        state.prompt_history = Some(history);
    }
    if session.get("unreadAfterStream") == Some(&Value::Bool(true)) {
        state.unread_after_stream = Some(true);
    }
    (state != ImportedLocalState::default()).then_some(state)
}

/// 已导入的会话与项目的本机状态：只给台账里完成的项，按它的对应换成新 id。
pub async fn imported_local_states(
    legacy: &LegacyFiles,
    ledger: &Ledger,
) -> Result<ImportedLocalStates, ImportError> {
    let imported = |kind: &str, old_id: &str| -> Result<Option<String>, ImportError> {
        let done = ledger
            .unit(kind, old_id)
            .map_err(ImportError::unexpected)?
            .is_some_and(|record| record.status == UnitStatus::Done);
        if !done {
            return Ok(None);
        }
        ledger.new_id(kind, old_id).map_err(ImportError::unexpected)
    };
    let (sessions, mut projects) =
        tokio::try_join!(read_legacy_sessions(legacy), read_legacy_projects(legacy))?;

    let mut states = IndexMap::new();
    for session in &sessions {
        if let Some(id) = imported("session", &to_js_string(session.get("id")))?
            && let Some(state) = local_state_of(session)
        {
            states.insert(id, state);
        }
    }
    // 旧侧栏里置顶的项目按 updatedAt 倒序排在最前
    projects.retain(|project| project.get("pinned") == Some(&Value::Bool(true)));
    let updated = |project: &Value| {
        project
            .get("updatedAt")
            .and_then(Value::as_f64)
            .unwrap_or(0.0)
    };
    projects.sort_by(|a, b| updated(b).total_cmp(&updated(a)));
    let mut pinned_project_ids = Vec::new();
    for project in &projects {
        if let Some(id) = imported("project", &to_js_string(project.get("id")))? {
            pinned_project_ids.push(id);
        }
    }
    Ok(ImportedLocalStates {
        sessions: states,
        pinned_project_ids,
    })
}
