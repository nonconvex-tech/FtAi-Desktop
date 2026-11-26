//! 执行器与台账，由 0.12 的 `runner.test.ts` 翻译：已完成的跳过、跳过与失败的每轮重判、补跑旧版本的完成记录、中止停在当前项、
//! 报告与 id 对应；另核对台账文件与 0.12 写下的逐字相同。

use std::path::Path;
use std::sync::{Arc, Mutex};

use ftai_plugin_importer::errors::ImportError;
use ftai_plugin_importer::ledger::{Ledger, record_key};
use ftai_plugin_importer::report::ReportBuilder;
use ftai_plugin_importer::runner::{
    IdMapping, ImportStep, ImportUnit, RunOptions, UnitOutcome, run_import,
};
use ftai_plugin_importer::types::{
    ImportFailure, ImportReport, ImportState, ImportStatus, ImportStepProgress,
};
use indexmap::IndexMap;
use tokio_util::sync::CancellationToken;

type Calls = Arc<Mutex<Vec<String>>>;
type Behavior = Arc<dyn Fn(CancellationToken) -> Result<UnitOutcome, ImportError> + Send + Sync>;

/// 一个单元的定义：每轮按它重新建出单元（同宿主重启后从旧数据重新列出）。
#[derive(Clone)]
struct Spec {
    key: &'static str,
    label: Option<&'static str>,
    minimum: u64,
    behavior: Behavior,
}

fn spec(key: &'static str) -> Spec {
    spec_with(key, |_| Ok(UnitOutcome::done()))
}

fn spec_with(
    key: &'static str,
    behavior: impl Fn(CancellationToken) -> Result<UnitOutcome, ImportError> + Send + Sync + 'static,
) -> Spec {
    Spec {
        key,
        label: None,
        minimum: 0,
        behavior: Arc::new(behavior),
    }
}

fn step(kind: &'static str, specs: Vec<Spec>, calls: &Calls) -> ImportStep {
    let calls = calls.clone();
    ImportStep::new(kind, move |_signal, _recorded| {
        let units = specs
            .iter()
            .map(|spec| {
                let (calls, behavior, key) = (calls.clone(), spec.behavior.clone(), spec.key);
                let mut unit = ImportUnit::new(key, move |signal| async move {
                    calls.lock().unwrap().push(key.to_owned());
                    behavior(signal)
                })
                .with_minimum_importer_version(spec.minimum);
                if let Some(label) = spec.label {
                    unit = unit.with_label(label);
                }
                unit
            })
            .collect();
        async move { Ok(units) }
    })
}

struct Run {
    status: ImportStatus,
    failures: Vec<(String, Option<String>, ImportFailure)>,
    report: ImportReport,
}

/// 每次运行都重开台账：与宿主重启后的情形一样，只剩落在盘上的记录。
async fn run(root: &Path, steps: &[ImportStep], importer: u64, signal: CancellationToken) -> Run {
    let ledger = Arc::new(Ledger::open(root).unwrap());
    let mut failures = Vec::new();
    let mut results = ReportBuilder::default();
    let clock = std::sync::atomic::AtomicU64::new(0);
    let status = run_import(
        steps,
        &ledger,
        RunOptions {
            importer,
            signal,
            on_progress: &mut |_| {},
            on_failure: &mut |kind, key, failure| {
                failures.push((kind.to_owned(), key.map(str::to_owned), failure.clone()))
            },
            on_result: &mut |kind, key, label, record| results.add(kind, key, label, record),
            now: &|| clock.fetch_add(1, std::sync::atomic::Ordering::SeqCst) + 1,
        },
    )
    .await
    .unwrap();
    let report = results.report(status.clone());
    Run {
        status,
        failures,
        report,
    }
}

async fn run_once(root: &Path, steps: &[ImportStep]) -> Run {
    run(root, steps, 1, CancellationToken::new()).await
}

fn ledger_files(root: &Path) -> Vec<(String, String)> {
    let mut files = Vec::new();
    for table in ["units", "ids"] {
        let Ok(entries) = std::fs::read_dir(root.join("ftai_import").join(table)) else {
            continue;
        };
        for entry in entries {
            let entry = entry.unwrap();
            files.push((
                format!("{table}/{}", entry.file_name().to_string_lossy()),
                std::fs::read_to_string(entry.path()).unwrap(),
            ));
        }
    }
    files.sort();
    files
}

fn progress(
    kind: &str,
    total: u64,
    done: u64,
    imported: u64,
    skipped: u64,
    failed: u64,
) -> ImportStepProgress {
    ImportStepProgress {
        kind: kind.into(),
        total,
        done,
        imported,
        skipped,
        failed,
        error: None,
    }
}

fn calls_of(calls: &Calls) -> Vec<String> {
    std::mem::take(&mut *calls.lock().unwrap())
}

#[tokio::test]
async fn only_units_asking_for_a_repair_rerun_an_older_completion_and_later_runs_skip_them() {
    let root = tempfile::tempdir().unwrap();
    let calls = Calls::default();
    run_once(
        root.path(),
        &[
            step("credential", vec![spec("managed-key")], &calls),
            step("session", vec![spec("session")], &calls),
        ],
    )
    .await;
    calls_of(&calls);
    let repaired_steps = || {
        let mut credential = spec("managed-key");
        credential.minimum = 2;
        [
            step("credential", vec![credential], &calls),
            step("session", vec![spec("session")], &calls),
        ]
    };
    let repaired = run(root.path(), &repaired_steps(), 2, CancellationToken::new()).await;
    assert_eq!(calls_of(&calls), ["managed-key"]);
    assert_eq!(
        (
            repaired.status.steps[0].done,
            repaired.status.steps[0].imported
        ),
        (1, 1)
    );
    let files = ledger_files(root.path());
    run(root.path(), &repaired_steps(), 2, CancellationToken::new()).await;
    assert!(calls_of(&calls).is_empty());
    assert_eq!(ledger_files(root.path()), files);
}

#[tokio::test]
async fn completed_units_are_not_rerun_while_skipped_and_failed_ones_are_judged_again() {
    let root = tempfile::tempdir().unwrap();
    let calls = Calls::default();
    let flaky = Arc::new(std::sync::atomic::AtomicBool::new(true));
    let steps = || {
        let flaky = flaky.clone();
        [step(
            "session",
            vec![
                spec("a"),
                spec_with("b", |_| Ok(UnitOutcome::skipped("remote-project"))),
                spec_with("c", move |_| {
                    if flaky.load(std::sync::atomic::Ordering::SeqCst) {
                        Err(ImportError::new("legacy-unreadable", "busy"))
                    } else {
                        Ok(UnitOutcome::done())
                    }
                }),
            ],
            &calls,
        )]
    };

    let first = run_once(root.path(), &steps()).await;
    assert_eq!(
        first.status,
        ImportStatus {
            state: ImportState::Finished,
            steps: vec![progress("session", 3, 1, 1, 1, 1)],
        }
    );
    assert_eq!(
        first.failures,
        [(
            "session".to_owned(),
            Some("c".to_owned()),
            ImportFailure {
                code: "legacy-unreadable".into(),
                message: "busy".into()
            }
        )]
    );

    flaky.store(false, std::sync::atomic::Ordering::SeqCst);
    calls_of(&calls);
    let second = run_once(root.path(), &steps()).await;
    assert_eq!(calls_of(&calls), ["b", "c"]);
    assert_eq!(second.status.steps, [progress("session", 3, 2, 1, 1, 0)]);
}

#[tokio::test]
async fn the_report_lists_skipped_failed_and_annotated_units_and_sums_legacy_counts() {
    let root = tempfile::tempdir().unwrap();
    let calls = Calls::default();
    let steps = || {
        let mut annotated = spec_with("a", |_| {
            Ok(UnitOutcome::Done {
                ids: Vec::new(),
                legacy: Some(IndexMap::from([("plan".to_owned(), 2)])),
                notes: vec!["remote-control-origin".into()],
            })
        });
        annotated.label = Some("甲");
        [step(
            "session",
            vec![
                annotated,
                spec_with("b", |_| {
                    Ok(UnitOutcome::Done {
                        ids: Vec::new(),
                        legacy: Some(IndexMap::from([("plan".to_owned(), 1)])),
                        notes: Vec::new(),
                    })
                }),
                spec_with("c", |_| Ok(UnitOutcome::skipped("remote-project"))),
                spec_with("d", |_| Err(ImportError::new("legacy-unreadable", "busy"))),
            ],
            &calls,
        )]
    };

    let first = run_once(root.path(), &steps()).await;
    let items = serde_json::to_value(&first.report.items).unwrap();
    assert_eq!(
        items,
        serde_json::json!([
            { "kind": "session", "key": "a", "label": "甲", "status": "done", "notes": ["remote-control-origin"] },
            { "kind": "session", "key": "c", "status": "skipped", "reason": "remote-project" },
            { "kind": "session", "key": "d", "status": "failed", "error": { "code": "legacy-unreadable", "message": "busy" } },
        ])
    );
    assert_eq!(
        first.report.legacy,
        IndexMap::from([("plan".to_owned(), 3)])
    );
    assert_eq!(
        (first.status.steps[0].done, first.status.steps[0].imported),
        (2, 2)
    );

    calls_of(&calls);
    let second = run_once(root.path(), &steps()).await;
    assert_eq!(calls_of(&calls), ["c", "d"]);
    assert_eq!(second.report.items, first.report.items);
    assert_eq!(second.report.legacy, first.report.legacy);
    assert_eq!(
        (second.status.steps[0].done, second.status.steps[0].imported),
        (2, 0)
    );
}

#[tokio::test]
async fn a_second_run_after_everything_is_done_is_a_no_op_on_the_ledger() {
    let root = tempfile::tempdir().unwrap();
    let calls = Calls::default();
    let steps = || {
        [step(
            "session",
            vec![
                spec_with("a", |_| {
                    Ok(UnitOutcome::Done {
                        ids: vec![IdMapping {
                            kind: "session".into(),
                            old_id: "a".into(),
                            new_id: "n-a".into(),
                        }],
                        legacy: None,
                        notes: Vec::new(),
                    })
                }),
                spec_with("b", |_| Ok(UnitOutcome::skipped("remote-project"))),
            ],
            &calls,
        )]
    };
    run_once(root.path(), &steps()).await;
    let before = ledger_files(root.path());
    assert_eq!(before.len(), 3);

    calls_of(&calls);
    run_once(root.path(), &steps()).await;
    assert_eq!(calls_of(&calls), ["b"]);
    assert_eq!(ledger_files(root.path()), before);
}

#[tokio::test]
async fn one_failure_does_not_stop_the_rest_and_an_unreadable_kind_is_recorded_on_the_kind() {
    let root = tempfile::tempdir().unwrap();
    let calls = Calls::default();
    let unreadable = ImportStep::new("config", |_, _| async {
        Err(ImportError::new(
            "legacy-malformed",
            "models.json is not valid JSON",
        ))
    });
    let run = run_once(
        root.path(),
        &[
            unreadable,
            step(
                "session",
                vec![
                    spec_with("a", |_| Err(ImportError::unexpected("boom"))),
                    spec("b"),
                ],
                &calls,
            ),
        ],
    )
    .await;
    assert_eq!(calls_of(&calls), ["a", "b"]);
    let mut config = progress("config", 0, 0, 0, 0, 0);
    config.error = Some(ImportFailure {
        code: "legacy-malformed".into(),
        message: "models.json is not valid JSON".into(),
    });
    assert_eq!(
        run.status.steps,
        [config, progress("session", 2, 1, 1, 0, 1)]
    );
    let failures: Vec<_> = run
        .failures
        .iter()
        .map(|(kind, key, failure)| (kind.as_str(), key.as_deref(), failure.code.as_str()))
        .collect();
    assert_eq!(
        failures,
        [
            ("config", None, "legacy-malformed"),
            ("session", Some("a"), "unexpected")
        ]
    );
}

#[tokio::test]
async fn aborting_stops_at_the_current_unit_without_recording_it_and_the_next_run_resumes_there() {
    let root = tempfile::tempdir().unwrap();
    let calls = Calls::default();
    let interrupt = Arc::new(std::sync::atomic::AtomicBool::new(true));
    let abort = CancellationToken::new();
    let steps = || {
        let (interrupt, abort) = (interrupt.clone(), abort.clone());
        [
            step(
                "session",
                vec![
                    spec("a"),
                    spec_with("b", move |_| {
                        if interrupt.load(std::sync::atomic::Ordering::SeqCst) {
                            abort.cancel();
                            return Err(ImportError::new("aborted", "aborted"));
                        }
                        Ok(UnitOutcome::done())
                    }),
                    spec("c"),
                ],
                &calls,
            ),
            step("goal", vec![spec("g")], &calls),
        ]
    };

    let first = run(root.path(), &steps(), 1, abort.clone()).await;
    assert_eq!(first.status.state, ImportState::Stopped);
    assert_eq!(calls_of(&calls), ["a", "b"]);
    assert!(first.failures.is_empty());

    interrupt.store(false, std::sync::atomic::Ordering::SeqCst);
    let second = run_once(root.path(), &steps()).await;
    assert_eq!(second.status.state, ImportState::Finished);
    assert_eq!(calls_of(&calls), ["b", "c", "g"]);
}

#[tokio::test]
async fn mapping_one_old_id_to_two_new_ids_fails_the_unit_and_keeps_the_first_mapping() {
    let root = tempfile::tempdir().unwrap();
    let calls = Calls::default();
    let mapped = |new_id: &'static str| {
        move |_| {
            Ok(UnitOutcome::Done {
                ids: vec![IdMapping {
                    kind: "session".into(),
                    old_id: "s-1".into(),
                    new_id: new_id.into(),
                }],
                legacy: None,
                notes: Vec::new(),
            })
        }
    };
    let run = run_once(
        root.path(),
        &[
            step("session", vec![spec_with("a", mapped("n-1"))], &calls),
            step("goal", vec![spec_with("g", mapped("n-2"))], &calls),
        ],
    )
    .await;
    let failed: Vec<u64> = run.status.steps.iter().map(|step| step.failed).collect();
    assert_eq!(failed, [0, 1]);
    assert!(run.failures[0].2.message.contains("already mapped"));
    let ledger = Ledger::open(root.path()).unwrap();
    assert_eq!(
        ledger.new_id("session", "s-1").unwrap().as_deref(),
        Some("n-1")
    );
}

#[test]
fn record_keys_are_path_safe_lowercase_and_keys_differing_in_case_do_not_collide() {
    let keys: Vec<String> = [
        "A",
        "a",
        "/Users/张三/project",
        "C:\\Users\\x",
        "Managed Provider",
    ]
    .into_iter()
    .map(|key| record_key("session", key))
    .collect();
    for key in &keys {
        let digest = key.strip_prefix("session-").unwrap();
        assert!(
            digest.len() == 32
                && digest
                    .bytes()
                    .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
        );
    }
    assert_eq!(
        keys.iter().collect::<std::collections::HashSet<_>>().len(),
        keys.len()
    );
    assert!(std::panic::catch_unwind(|| record_key("Session", "a")).is_err());
    assert!(std::panic::catch_unwind(|| record_key("session:x", "a")).is_err());
    // 同 0.12 写下的记录名（样本跑批里 `credential` 的 `login-token`）
    assert_eq!(
        record_key("credential", "login-token"),
        "credential-936cef147c65abc808defb3598daa752"
    );
}

#[tokio::test]
async fn ledger_files_are_byte_for_byte_those_0_12_writes() {
    let root = tempfile::tempdir().unwrap();
    let calls = Calls::default();
    // 0.12 的跑批写下的那一条：跳过的登录令牌
    let steps = [step(
        "credential",
        vec![spec_with("login-token", |_| {
            Ok(UnitOutcome::skipped("legacy-token-missing"))
        })],
        &calls,
    )];
    let ledger = Arc::new(Ledger::open(root.path()).unwrap());
    run_import(
        &steps,
        &ledger,
        RunOptions {
            importer: 2,
            signal: CancellationToken::new(),
            on_progress: &mut |_| {},
            on_failure: &mut |_, _, _| {},
            on_result: &mut |_, _, _, _| {},
            now: &|| 1792944868177,
        },
    )
    .await
    .unwrap();
    assert_eq!(
        std::fs::read_to_string(
            root.path()
                .join("ftai_import/units/credential-936cef147c65abc808defb3598daa752.json")
        )
        .unwrap(),
        "{\n  \"version\": 3,\n  \"record\": {\n    \"kind\": \"credential\",\n    \"key\": \"login-token\",\n    \"status\": \"skipped\",\n    \"importer\": 2,\n    \"at\": 1792944868177,\n    \"reason\": \"legacy-token-missing\"\n  }\n}\n"
    );
}
