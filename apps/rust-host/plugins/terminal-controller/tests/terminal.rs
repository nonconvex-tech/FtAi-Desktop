//! 一个终端的屏幕连续性与进程归属（由 0.12 的 `terminal.test.ts` 翻译）。

mod common;

use std::sync::Arc;

use common::{FakeProcess, spin};
use ftai_plugin_terminal_controller::terminal::BrowserTerminal;
use ftai_plugin_terminal_controller::types::{
    TerminalFrame, TerminalShell, TerminalState, WebTerminalInfo,
};
use ftai_remote::RemoteError;
use futures::StreamExt;
use futures::stream::BoxStream;

fn info() -> WebTerminalInfo {
    WebTerminalInfo {
        id: "terminal-test".into(),
        title: "bash".into(),
        shell: TerminalShell {
            path: "/bin/bash".into(),
            name: "bash".into(),
            args: vec!["-i".into()],
        },
        cwd: "/workspace".into(),
        cols: 80,
        rows: 24,
        state: TerminalState::Running,
        exit_code: None,
        error: None,
        controller_id: None,
    }
}

fn fixture() -> (BrowserTerminal, Arc<FakeProcess>) {
    let (process, handle) = FakeProcess::new();
    (BrowserTerminal::new(handle, info(), 100, 100_000), process)
}

type Frames = BoxStream<'static, Result<TerminalFrame, RemoteError>>;

async fn attach(terminal: &BrowserTerminal, id: &str) -> (Frames, TerminalFrame) {
    let mut frames = terminal.follow(id.to_owned());
    let baseline = frames.next().await.unwrap().unwrap();
    (frames, baseline)
}

async fn frame(frames: &mut Frames) -> TerminalFrame {
    frames
        .next()
        .await
        .expect("stream ended before its expected frame")
        .unwrap()
}

fn output(frame: &TerminalFrame) -> &str {
    match frame {
        TerminalFrame::Output { data, .. } => data,
        other => panic!("expected output, got {other:?}"),
    }
}

fn state(frame: &TerminalFrame) -> &WebTerminalInfo {
    match frame {
        TerminalFrame::State { info } | TerminalFrame::Snapshot { info, .. } => info,
        other => panic!("expected state, got {other:?}"),
    }
}

fn reason(error: RemoteError) -> String {
    assert_eq!(
        error.code, "terminal/control-unavailable",
        "{}",
        error.message
    );
    error.details.unwrap()["reason"]
        .as_str()
        .unwrap()
        .to_owned()
}

#[tokio::test]
async fn the_screen_is_restored_after_detach_without_rerunning_the_shell_or_duplicating_output() {
    let (terminal, process) = fixture();
    let (mut first, baseline) = attach(&terminal, "first").await;
    assert!(matches!(
        baseline,
        TerminalFrame::Snapshot { sequence: 0, .. }
    ));
    process.emit("hello\r\n");
    let next = frame(&mut first).await;
    assert_eq!(
        (
            output(&next),
            matches!(next, TerminalFrame::Output { sequence: 1, .. })
        ),
        ("hello\r\n", true)
    );
    drop(first);
    spin().await;
    assert_eq!(process.terminated(), 0);
    process.emit("world");
    spin().await;
    let (mut second, baseline) = attach(&terminal, "second").await;
    let mut seen = serde_json::to_string(&baseline).unwrap();
    if !seen.contains("world") {
        seen += &serde_json::to_string(&frame(&mut second).await).unwrap();
    }
    assert!(seen.contains("hello") && seen.contains("world"), "{seen}");
    assert_eq!(process.terminated(), 0);
}

#[tokio::test]
async fn split_utf8_is_preserved_the_newest_attachment_gets_input_and_resizing_updates_both_screens()
 {
    let (terminal, process) = fixture();
    let (mut first, _) = attach(&terminal, "first").await;
    let encoded = "终端".as_bytes();
    process.emit(&encoded[..2]);
    spin().await;
    process.emit(&encoded[2..]);
    assert_eq!(output(&frame(&mut first).await), "终端");
    let (second, _) = attach(&terminal, "second").await;
    assert_eq!(
        reason(terminal.write("first", "ignored".into()).await.unwrap_err()),
        "read-only"
    );
    terminal.write("second", "\t".into()).await.unwrap();
    assert_eq!(*process.writes.lock().unwrap(), vec!["\t"]);
    terminal.resize("second", 100, 30).await.unwrap();
    assert_eq!(*process.resizes.lock().unwrap(), vec![(100, 30)]);
    assert_eq!((terminal.info().cols, terminal.info().rows), (100, 30));
    drop(second);
    assert_eq!(terminal.info().controller_id, None);
}

#[tokio::test]
async fn exit_facts_and_the_screen_stay_until_explicit_cleanup_and_no_replacement_is_started() {
    let (terminal, process) = fixture();
    let (mut first, _) = attach(&terminal, "first").await;
    process.emit("done");
    process.end();
    process.exit(Ok(7));
    assert_eq!(output(&frame(&mut first).await), "done");
    let exited = frame(&mut first).await;
    assert_eq!(
        (state(&exited).state, state(&exited).exit_code),
        (TerminalState::Exited, Some(7))
    );
    assert_eq!(process.terminated(), 0);
    let (_second, baseline) = attach(&terminal, "second").await;
    assert_eq!(state(&baseline).exit_code, Some(7));
    terminal.close().await.unwrap();
    assert_eq!(process.terminated(), 1);
}

#[tokio::test]
async fn final_output_and_exit_state_are_drained_before_followers_close() {
    let (terminal, process) = fixture();
    let (mut first, _) = attach(&terminal, "first").await;
    *process.on_terminate.lock().unwrap() = Some(Box::new(|process: &FakeProcess| {
        process.emit("FINAL OUTPUT\r\n");
        process.end();
        process.exit(Ok(0));
    }));
    terminal.close().await.unwrap();
    assert_eq!(output(&frame(&mut first).await), "FINAL OUTPUT\r\n");
    assert_eq!(state(&frame(&mut first).await).state, TerminalState::Exited);
    assert!(first.next().await.is_none());
}

#[tokio::test]
async fn input_is_refused_before_attachment_during_close_and_after_exit() {
    let (terminal, process) = fixture();
    assert_eq!(
        reason(terminal.write("first", "ignored".into()).await.unwrap_err()),
        "read-only"
    );
    let (mut first, _) = attach(&terminal, "first").await;
    process.end();
    process.exit(Ok(0));
    assert_eq!(state(&frame(&mut first).await).state, TerminalState::Exited);
    assert_eq!(
        reason(terminal.write("first", "ignored".into()).await.unwrap_err()),
        "not-running"
    );
    assert_eq!(
        reason(terminal.resize("first", 100, 30).await.unwrap_err()),
        "not-running"
    );
    let closing = tokio::spawn({
        let terminal = terminal.clone();
        async move { terminal.close().await }
    });
    spin().await;
    assert_eq!(
        reason(terminal.write("first", "ignored".into()).await.unwrap_err()),
        "not-running"
    );
    closing.await.unwrap().unwrap();
    assert!(process.writes.lock().unwrap().is_empty());
    assert!(process.resizes.lock().unwrap().is_empty());
}

#[tokio::test]
async fn the_input_controller_is_kept_when_an_older_follower_detaches() {
    let (terminal, process) = fixture();
    let (first, _) = attach(&terminal, "first").await;
    let (mut second, _) = attach(&terminal, "second").await;
    drop(first);
    assert_eq!(terminal.info().controller_id.as_deref(), Some("second"));
    terminal.rename("build output".into());
    let renamed = frame(&mut second).await;
    assert_eq!(
        (
            state(&renamed).title.as_str(),
            state(&renamed).controller_id.as_deref()
        ),
        ("build output", Some("second"))
    );
    terminal.write("second", "pwd\r".into()).await.unwrap();
    assert_eq!(*process.writes.lock().unwrap(), vec!["pwd\r"]);
}

#[tokio::test]
async fn an_attachment_dropped_before_its_snapshot_does_not_take_input() {
    let (terminal, process) = fixture();
    let (_first, _) = attach(&terminal, "first").await;
    let (entered, entering) = tokio::sync::oneshot::channel();
    let (release, released) = tokio::sync::oneshot::channel();
    *process.write_gate.lock().unwrap() = Some((entered, released));
    let writing = tokio::spawn({
        let terminal = terminal.clone();
        async move { terminal.write("first", "pwd\r".into()).await }
    });
    entering.await.unwrap();
    // 写入占着顺序：新的接入在等快照时就被丢掉
    let late = tokio::spawn({
        let mut frames = terminal.follow("late".into());
        async move { frames.next().await.map(|frame| frame.is_ok()) }
    });
    spin().await;
    late.abort();
    release.send(()).unwrap();
    writing.await.unwrap().unwrap();
    spin().await;
    assert_eq!(terminal.info().controller_id.as_deref(), Some("first"));
}

#[tokio::test]
async fn operations_continue_after_a_provider_write_or_resize_fails() {
    let (terminal, process) = fixture();
    let (_first, _) = attach(&terminal, "first").await;
    process
        .write_failures
        .lock()
        .unwrap()
        .push_back("input transport failed".into());
    process
        .resize_failures
        .lock()
        .unwrap()
        .push_back("resize transport failed".into());
    assert!(
        terminal
            .write("first", "failed".into())
            .await
            .unwrap_err()
            .message
            .contains("input transport failed")
    );
    assert!(
        terminal
            .resize("first", 100, 30)
            .await
            .unwrap_err()
            .message
            .contains("resize transport failed")
    );
    assert_eq!((terminal.info().cols, terminal.info().rows), (80, 24));
    terminal.write("first", "accepted".into()).await.unwrap();
    terminal.resize("first", 90, 25).await.unwrap();
    assert_eq!(
        process.writes.lock().unwrap().last().map(String::as_str),
        Some("accepted")
    );
    assert_eq!((terminal.info().cols, terminal.info().rows), (90, 25));
}

#[tokio::test]
async fn a_failed_process_outcome_is_published_and_its_recovery_screen_kept() {
    let (terminal, process) = fixture();
    let (mut first, _) = attach(&terminal, "first").await;
    process.emit("last output");
    process.end();
    process.exit(Err("process wait failed".into()));
    assert_eq!(output(&frame(&mut first).await), "last output");
    let failed = frame(&mut first).await;
    assert_eq!(
        (state(&failed).state, state(&failed).error.as_deref()),
        (TerminalState::Failed, Some("process wait failed"))
    );
    let (_second, baseline) = attach(&terminal, "second").await;
    match baseline {
        TerminalFrame::Snapshot { screen, info, .. } => {
            assert!(screen.contains("last output"), "{screen:?}");
            assert_eq!(info.state, TerminalState::Failed);
        }
        other => panic!("{other:?}"),
    }
}

#[tokio::test]
async fn an_output_stream_failure_is_published_even_when_the_process_wait_succeeds() {
    let (terminal, process) = fixture();
    let (mut first, _) = attach(&terminal, "first").await;
    process.fail_output("output transport failed");
    process.exit(Ok(0));
    let failed = frame(&mut first).await;
    assert_eq!(
        (state(&failed).state, state(&failed).error.as_deref()),
        (TerminalState::Failed, Some("output transport failed"))
    );
}

#[tokio::test]
async fn incomplete_utf8_at_eof_is_flushed_before_the_exit_is_published() {
    let (terminal, process) = fixture();
    let (mut first, _) = attach(&terminal, "first").await;
    process.emit([0xe7, 0xbb]);
    process.end();
    process.exit(Ok(0));
    assert_eq!(output(&frame(&mut first).await), "\u{FFFD}");
    assert_eq!(state(&frame(&mut first).await).state, TerminalState::Exited);
}

#[tokio::test]
async fn a_leading_utf8_bom_is_preserved() {
    let (terminal, process) = fixture();
    let (mut first, _) = attach(&terminal, "first").await;
    process.emit("\u{FEFF}终端");
    assert_eq!(output(&frame(&mut first).await), "\u{FEFF}终端");
}

#[tokio::test]
async fn concurrent_closes_are_shared_and_a_failed_termination_can_be_retried() {
    let (terminal, process) = fixture();
    let (_first, _) = attach(&terminal, "first").await;
    process
        .terminate_failures
        .lock()
        .unwrap()
        .push_back("process range remains alive".into());
    let (a, b) = tokio::join!(terminal.close(), terminal.close());
    assert!(a.unwrap_err().message.contains("remains alive"));
    assert!(b.unwrap_err().message.contains("remains alive"));
    assert_eq!(process.terminated(), 1);
    terminal
        .write("first", "retry cleanup next".into())
        .await
        .unwrap();
    terminal.close().await.unwrap();
    assert_eq!(process.terminated(), 2);
}

#[tokio::test]
async fn retention_is_refused_before_commit_and_an_uncommitted_screen_is_disposed_directly() {
    let (terminal, process) = fixture();
    let refused = terminal.retain().err().unwrap();
    assert!(refused.message.contains("not been committed"));
    terminal.dispose().await.unwrap();
    assert_eq!(process.terminated(), 1);
}
