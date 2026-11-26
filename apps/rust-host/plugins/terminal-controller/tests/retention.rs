//! 输出跟随者（由 0.12 的 `stream.test.ts` 翻译）与窗口持有、空闲回收（由 `retention.test.ts` 翻译）。
//! 0.12 用假计时器，这里用 tokio 的暂停时钟逐毫秒推进。

mod common;

use std::collections::VecDeque;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use common::spin;
use ftai_plugin_terminal_controller::follower::TerminalFollower;
use ftai_plugin_terminal_controller::process::{Activity, ActivityState};
use ftai_plugin_terminal_controller::retention::{RetentionPolicy, TerminalRetention};
use ftai_plugin_terminal_controller::types::{TerminalFrame, TerminalRetentionFrame};
use ftai_remote::RemoteError;
use futures::{FutureExt, StreamExt};
use tokio::sync::oneshot;

fn frame() -> TerminalFrame {
    TerminalFrame::Output {
        sequence: 1,
        data: "终端".into(),
    }
}

fn frame_bytes() -> usize {
    serde_json::to_string(&frame()).unwrap().len()
}

mod follower {
    use super::*;

    #[tokio::test]
    async fn accepts_the_exact_byte_limit_and_restores_capacity_after_each_frame_is_consumed() {
        let follower = TerminalFollower::new(frame_bytes());
        follower.push(frame());
        assert_eq!(follower.next().await.unwrap().unwrap(), frame());
        follower.push(frame());
        follower.finish();
        follower.push(TerminalFrame::Output {
            sequence: 2,
            data: "终端".into(),
        });
        assert_eq!(follower.next().await.unwrap().unwrap(), frame());
        assert!(follower.next().await.is_none());
    }

    #[tokio::test]
    async fn fails_accumulated_overflow_using_encoded_byte_size() {
        let follower = TerminalFollower::new(frame_bytes());
        follower.push(frame());
        follower.push(frame());
        let error = follower.next().await.unwrap().unwrap_err();
        assert!(
            error.message.contains("reconnect to recover"),
            "{}",
            error.message
        );
        // 一个更小的上限装不下一帧时同样明确失败，不静默丢掉
        let tiny = TerminalFollower::new(16);
        tiny.push(frame());
        assert!(
            tiny.next()
                .await
                .unwrap()
                .unwrap_err()
                .message
                .contains("buffer")
        );
    }

    #[tokio::test]
    async fn discards_queued_data_when_detached_and_ignores_later_output() {
        let follower = TerminalFollower::new(1000);
        follower.push(frame());
        follower.close();
        follower.push(frame());
        assert!(follower.next().await.is_none());
    }

    #[tokio::test]
    async fn wakes_a_waiting_reader_for_output_and_then_for_graceful_completion() {
        let follower = TerminalFollower::new(1000);
        let reader = follower.clone();
        let reading = tokio::spawn(async move { reader.next().await });
        spin().await;
        follower.push(frame());
        assert_eq!(reading.await.unwrap().unwrap().unwrap(), frame());
        let reader = follower.clone();
        let finishing = tokio::spawn(async move { reader.next().await });
        spin().await;
        follower.finish();
        assert!(finishing.await.unwrap().is_none());
    }

    #[tokio::test]
    async fn closes_the_follower_when_its_consumer_drops_the_stream_before_eof() {
        let follower = TerminalFollower::new(1000);
        let mut stream = Box::pin(ftai_plugin_terminal_controller::follower::read(
            follower.clone(),
        ));
        follower.push(frame());
        assert_eq!(stream.next().await.unwrap().unwrap(), frame());
        drop(stream);
        follower.push(frame());
        assert!(follower.next().await.is_none());
    }
}

struct Fixture {
    owner: TerminalRetention,
    activity: Arc<Mutex<VecDeque<oneshot::Receiver<Result<Activity, String>>>>>,
    state: Arc<Mutex<Result<Activity, String>>>,
    failures: Arc<Mutex<VecDeque<String>>>,
    inspections: Arc<AtomicUsize>,
    terminations: Arc<AtomicUsize>,
    terminate_gate: Arc<Mutex<Option<oneshot::Receiver<()>>>>,
    failed: Arc<AtomicUsize>,
}

fn fixture(unattended: u64, retry: u64) -> Fixture {
    let state = Arc::new(Mutex::new(Ok(Activity {
        state: ActivityState::Idle,
        revision: 1,
    })));
    let activity: Arc<Mutex<VecDeque<oneshot::Receiver<Result<Activity, String>>>>> =
        Arc::default();
    let failures: Arc<Mutex<VecDeque<String>>> = Arc::default();
    let inspections = Arc::new(AtomicUsize::new(0));
    let terminations = Arc::new(AtomicUsize::new(0));
    let terminate_gate: Arc<Mutex<Option<oneshot::Receiver<()>>>> = Arc::default();
    let failed = Arc::new(AtomicUsize::new(0));
    let owner = TerminalRetention::new(
        RetentionPolicy {
            unattended_timeout: Duration::from_millis(unattended),
            poll_interval: Duration::from_millis(10),
            cleanup_retry: Duration::from_millis(retry),
        },
        {
            let (state, activity, inspections) =
                (state.clone(), activity.clone(), inspections.clone());
            Arc::new(move || {
                inspections.fetch_add(1, Ordering::SeqCst);
                let gate = activity.lock().unwrap().pop_front();
                let current = state.lock().unwrap().clone();
                async move {
                    match gate {
                        Some(gate) => gate.await.unwrap_or(Err("dropped".into())),
                        None => current,
                    }
                }
                .boxed()
            })
        },
        {
            let (failures, terminations, gate) = (
                failures.clone(),
                terminations.clone(),
                terminate_gate.clone(),
            );
            Arc::new(move || {
                terminations.fetch_add(1, Ordering::SeqCst);
                let failure = failures.lock().unwrap().pop_front();
                let gate = gate.lock().unwrap().take();
                async move {
                    if let Some(gate) = gate {
                        let _ = gate.await;
                    }
                    match failure {
                        Some(failure) => Err(RemoteError::internal(failure)),
                        None => Ok(()),
                    }
                }
                .boxed()
            })
        },
        {
            let failed = failed.clone();
            Arc::new(move |_| {
                failed.fetch_add(1, Ordering::SeqCst);
            })
        },
    );
    Fixture {
        owner,
        activity,
        state,
        failures,
        inspections,
        terminations,
        terminate_gate,
        failed,
    }
}

impl Fixture {
    fn terminated(&self) -> usize {
        self.terminations.load(Ordering::SeqCst)
    }

    fn set(&self, state: ActivityState, revision: u64) {
        *self.state.lock().unwrap() = Ok(Activity { state, revision });
    }

    /// 下一次观察挂起，直到测试给出结果。
    fn pending_observation(&self) -> oneshot::Sender<Result<Activity, String>> {
        let (resolve, pending) = oneshot::channel();
        self.activity.lock().unwrap().push_back(pending);
        resolve
    }
}

/// 逐毫秒推进暂停的时钟（同假计时器：链式安排的计时按各自的到期时间触发）。
async fn step(millis: u64) {
    spin().await;
    for _ in 0..millis {
        tokio::time::advance(Duration::from_millis(1)).await;
        spin().await;
    }
}

async fn retained(
    owner: &TerminalRetention,
) -> futures::stream::BoxStream<'static, Result<TerminalRetentionFrame, RemoteError>> {
    let mut stream = owner.retain().unwrap().boxed();
    assert_eq!(
        stream.next().await.unwrap().unwrap(),
        TerminalRetentionFrame::Retained
    );
    stream
}

mod retention {
    use super::*;

    #[tokio::test(start_paused = true)]
    async fn the_whole_idle_grace_starts_at_the_first_positive_observation_and_clears_only_at_its_deadline()
     {
        let h = fixture(100, 20);
        step(99).await;
        assert_eq!(h.terminated(), 0);
        step(1).await;
        assert_eq!(h.terminated(), 1);
        step(1000).await;
        assert_eq!(h.terminated(), 1);
    }

    #[tokio::test(start_paused = true)]
    async fn two_windows_are_held_independently_and_a_fresh_grace_starts_after_the_last_disconnect()
    {
        let h = fixture(100, 20);
        let first = retained(&h.owner).await;
        let second = retained(&h.owner).await;
        drop(first);
        step(500).await;
        assert_eq!(h.inspections.load(Ordering::SeqCst), 0);
        drop(second);
        step(99).await;
        assert_eq!(h.terminated(), 0);
        step(1).await;
        assert_eq!(h.terminated(), 1);
    }

    #[tokio::test(start_paused = true)]
    async fn busy_and_unknown_work_is_protected_then_gets_the_full_idle_grace() {
        for state in [ActivityState::Busy, ActivityState::Unknown] {
            let h = fixture(100, 20);
            h.set(state, 2);
            step(1000).await;
            assert_eq!(h.terminated(), 0);
            h.set(ActivityState::Idle, 3);
            step(109).await;
            assert_eq!(h.terminated(), 0);
            step(1).await;
            assert_eq!(h.terminated(), 1);
        }
    }

    #[tokio::test(start_paused = true)]
    async fn failed_inspection_input_and_intervening_revisions_invalidate_elapsed_grace() {
        let h = fixture(100, 20);
        step(90).await;
        let (fail, failing) = oneshot::channel();
        h.activity.lock().unwrap().push_back(failing);
        fail.send(Err("SSH unavailable".into())).unwrap();
        step(90).await;
        h.owner.invalidate();
        step(90).await;
        h.set(ActivityState::Idle, 2);
        step(100).await;
        assert_eq!(h.terminated(), 0);
        step(10).await;
        assert_eq!(h.terminated(), 1);
    }

    #[tokio::test(start_paused = true)]
    async fn an_observation_invalidated_by_a_reconnect_and_its_disconnect_is_discarded() {
        let h = fixture(100, 20);
        step(90).await;
        let pending = h.pending_observation();
        step(10).await;
        let stream = retained(&h.owner).await;
        drop(stream);
        pending
            .send(Ok(Activity {
                state: ActivityState::Idle,
                revision: 1,
            }))
            .unwrap();
        step(99).await;
        assert_eq!(h.terminated(), 0);
        step(1).await;
        assert_eq!(h.terminated(), 1);
    }

    #[tokio::test(start_paused = true)]
    async fn failed_cleanup_stays_closed_to_new_holders_and_retries_once_without_a_new_grace() {
        let h = fixture(100, 20);
        h.failures
            .lock()
            .unwrap()
            .push_back("process still alive".into());
        step(100).await;
        assert_eq!(h.failed.load(Ordering::SeqCst), 1);
        let refused = h.owner.retain().err().unwrap();
        assert_eq!(refused.code, "terminal/unavailable");
        step(19).await;
        assert_eq!(h.terminated(), 1);
        step(1).await;
        assert_eq!(h.terminated(), 2);
    }

    #[tokio::test(start_paused = true)]
    async fn explicit_cleanup_is_joined_held_streams_end_and_disposal_awaits_it() {
        let h = fixture(100, 20);
        let mut stream = retained(&h.owner).await;
        let (release, gate) = oneshot::channel();
        *h.terminate_gate.lock().unwrap() = Some(gate);
        let first = tokio::spawn(h.owner.close());
        let second = tokio::spawn(h.owner.close());
        assert!(stream.next().await.is_none(), "closing ends the hold");
        release.send(()).unwrap();
        first.await.unwrap().unwrap();
        second.await.unwrap().unwrap();
        h.owner.dispose().await.unwrap();
        assert_eq!(h.terminated(), 1);
    }

    #[tokio::test(start_paused = true)]
    async fn automatic_reclamation_can_be_disabled_while_explicit_cleanup_still_works() {
        let h = fixture(0, 20);
        step(1000).await;
        assert_eq!(h.inspections.load(Ordering::SeqCst), 0);
        h.owner.close().await.unwrap();
        assert_eq!(h.terminated(), 1);
    }

    #[tokio::test(start_paused = true)]
    async fn a_long_cleanup_retry_is_not_shortened() {
        let h = fixture(0, 3_000_000_000);
        h.failures.lock().unwrap().push_back("retry".into());
        assert!(h.owner.close().await.is_err());
        tokio::time::advance(Duration::from_millis(2_999_999_999)).await;
        spin().await;
        assert_eq!(h.terminated(), 1);
        step(1).await;
        assert_eq!(h.terminated(), 2);
    }

    #[tokio::test(start_paused = true)]
    async fn a_disconnect_during_an_outstanding_observation_does_not_overlap_activity_queries() {
        let h = fixture(100, 20);
        let pending = h.pending_observation();
        spin().await;
        let stream = retained(&h.owner).await;
        drop(stream);
        spin().await;
        assert_eq!(h.inspections.load(Ordering::SeqCst), 1);
        // 进行中的那次结束后才补一次（不重叠）；0.12 等到下一个间隔，这里立即补上，给断开后的空闲观察一个及时的起点
        pending
            .send(Ok(Activity {
                state: ActivityState::Idle,
                revision: 1,
            }))
            .unwrap();
        spin().await;
        assert_eq!(h.inspections.load(Ordering::SeqCst), 2);
        assert_eq!(h.terminated(), 0);
    }

    #[tokio::test(start_paused = true)]
    async fn disposal_waits_for_the_in_flight_observation_before_reporting_a_cleanup_failure() {
        let h = fixture(100, 20);
        let pending = h.pending_observation();
        spin().await;
        h.failures
            .lock()
            .unwrap()
            .push_back("cleanup failed".into());
        let owner = h.owner.clone();
        let disposed = tokio::spawn(async move { owner.dispose().await });
        spin().await;
        assert!(!disposed.is_finished());
        pending
            .send(Ok(Activity {
                state: ActivityState::Unknown,
                revision: 1,
            }))
            .unwrap();
        let error = disposed.await.unwrap().unwrap_err();
        assert!(
            error.message.contains("cleanup failed"),
            "{}",
            error.message
        );
    }

    #[tokio::test(start_paused = true)]
    async fn disposal_waits_for_pending_cleanup_when_the_observation_settles_first() {
        let h = fixture(100, 20);
        let observed = h.pending_observation();
        let (cleanup, gate) = oneshot::channel();
        *h.terminate_gate.lock().unwrap() = Some(gate);
        spin().await;
        let owner = h.owner.clone();
        let disposed = tokio::spawn(async move { owner.dispose().await });
        observed
            .send(Ok(Activity {
                state: ActivityState::Unknown,
                revision: 1,
            }))
            .unwrap();
        spin().await;
        assert!(!disposed.is_finished());
        cleanup.send(()).unwrap();
        disposed.await.unwrap().unwrap();
    }
}
