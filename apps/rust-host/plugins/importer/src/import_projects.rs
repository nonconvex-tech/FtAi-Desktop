//! 项目 → 工作区（同 0.12 导入器的 `import-projects.ts`，读 `desktop/projects.json`）：本地项目建成
//! 工作区，会话导入时再归入。
//!
//! - 旧侧栏的项目顺序是置顶的在前、其余按 `updatedAt` 倒序；新建的工作区排在登记的最前，所以按 `updatedAt` 从旧到新逐个建。
//!   置顶写在渲染进程偏好里，由界面并入（`localStates`）。
//! - 同一目录已有工作区（用户在新版里先建了，或上次建好后还没记台账就退出了）时沿用它，不改名、不挪位置。工作区 id 是随机的、
//!   不能由旧数据算出，靠「按目录建是幂等的」保证重跑不重复建。
//! - 远程项目暂不迁移；目录已经不在的项目记为跳过，每一轮重新判断（外接盘重新接上后就能导入）。

use std::sync::Arc;

use serde_json::Value;

use crate::errors::{ImportError, is_missing_path};
use crate::legacy::js::str_of;
use crate::legacy::session_list::read_legacy_projects;
use crate::legacy_files::LegacyFiles;
use crate::runner::{IdMapping, ImportStep, ImportUnit, UnitOutcome};
use crate::targets::Workspaces;

async fn import_project(
    workspaces: &dyn Workspaces,
    project: &Value,
) -> Result<UnitOutcome, ImportError> {
    let folder = match str_of(project, "folderPath") {
        Some(folder) if project.get("remote").is_none() => folder,
        _ => return Ok(UnitOutcome::skipped("remote-project")),
    };
    let name = str_of(project, "name").unwrap_or("");
    match workspaces
        .create(folder, (!name.is_empty()).then_some(name))
        .await
    {
        Ok(workspace) => Ok(UnitOutcome::Done {
            ids: vec![IdMapping {
                kind: "project".into(),
                old_id: str_of(project, "id").unwrap_or("").to_owned(),
                new_id: workspace,
            }],
            legacy: None,
            notes: Vec::new(),
        }),
        // 工作区插件对不存在与不是目录报同一个错，按目录自己分开（同 0.12 按 ENOENT、ENOTDIR 认）
        Err(error) => match tokio::fs::metadata(folder).await {
            Err(missing) if is_missing_path(&missing) => {
                Ok(UnitOutcome::skipped("project-directory-missing"))
            }
            _ => Err(error.into()),
        },
    }
}

pub fn project_step(legacy: Arc<LegacyFiles>, workspaces: Arc<dyn Workspaces>) -> ImportStep {
    ImportStep::new("project", move |_signal, _recorded| {
        let (legacy, workspaces) = (legacy.clone(), workspaces.clone());
        async move {
            let mut projects = read_legacy_projects(&legacy).await?;
            let updated_at = |project: &Value| {
                project
                    .get("updatedAt")
                    .and_then(Value::as_f64)
                    .unwrap_or(0.0)
            };
            projects.sort_by(|a, b| updated_at(a).total_cmp(&updated_at(b)));
            Ok(projects
                .into_iter()
                .map(|project| {
                    let name = str_of(&project, "name").unwrap_or("");
                    let label = if name.is_empty() {
                        str_of(&project, "folderPath").unwrap_or("")
                    } else {
                        name
                    };
                    let label = label.to_owned();
                    let workspaces = workspaces.clone();
                    let key = str_of(&project, "id").unwrap_or("").to_owned();
                    let unit = ImportUnit::new(key, move |_| async move {
                        import_project(workspaces.as_ref(), &project).await
                    });
                    if label.is_empty() {
                        unit
                    } else {
                        unit.with_label(label)
                    }
                })
                .collect())
        }
    })
}
