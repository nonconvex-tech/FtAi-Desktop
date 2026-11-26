//! 等瀑布监听者的时钟：监听者调用 `next` 之后，下游可能在等用户（提问卡片），这段时间不算监听者的。监听者自己的时间累计到上限才算超时。

use std::sync::Arc;
use std::time::Duration;

use tokio::sync::watch;
use tokio::time::Instant;

/// 一个监听者这一次调用的时钟。
#[derive(Clone)]
pub(crate) struct ListenerClock {
    /// 正在跑下游（`next`）。
    downstream: Arc<watch::Sender<bool>>,
}

/// 下游跑完（或这次 `next` 被丢掉）时恢复计时。
pub(crate) struct Waiting(Arc<watch::Sender<bool>>);

impl Drop for Waiting {
    fn drop(&mut self) {
        self.0.send_replace(false);
    }
}

impl ListenerClock {
    pub(crate) fn new() -> ListenerClock {
        ListenerClock {
            downstream: Arc::new(watch::channel(false).0),
        }
    }

    /// 下游开始跑：丢掉返回值之前停表。
    pub(crate) fn downstream(&self) -> Waiting {
        self.downstream.send_replace(true);
        Waiting(self.downstream.clone())
    }

    /// 等 `work` 结束；监听者自己的时间累计超过 `limit` 时为 None。
    pub(crate) async fn limit<T>(
        &self,
        limit: Duration,
        work: impl Future<Output = T>,
    ) -> Option<T> {
        tokio::pin!(work);
        let mut left = limit;
        let mut state = self.downstream.subscribe();
        loop {
            if *state.borrow_and_update() {
                tokio::select! {
                    output = &mut work => return Some(output),
                    _ = state.changed() => continue,
                }
            }
            let started = Instant::now();
            tokio::select! {
                output = &mut work => return Some(output),
                () = tokio::time::sleep(left) => return None,
                _ = state.changed() => left = left.saturating_sub(started.elapsed()),
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use futures::FutureExt;

    use super::*;

    const LIMIT: Duration = Duration::from_secs(60);

    #[tokio::test(start_paused = true)]
    async fn only_the_listeners_own_time_counts() {
        let clock = ListenerClock::new();
        let waiting_clock = clock.clone();
        // 自己 40 秒，等下游 300 秒，再自己 15 秒：累计 55 秒，没有超时
        let work = async move {
            tokio::time::sleep(Duration::from_secs(40)).await;
            let waiting = waiting_clock.downstream();
            tokio::time::sleep(Duration::from_secs(300)).await;
            drop(waiting);
            tokio::time::sleep(Duration::from_secs(15)).await;
            "done"
        };
        let started = Instant::now();
        assert_eq!(clock.limit(LIMIT, work).await, Some("done"));
        assert_eq!(started.elapsed(), Duration::from_secs(355));
    }

    #[tokio::test(start_paused = true)]
    async fn the_time_before_and_after_next_adds_up_to_the_limit() {
        let clock = ListenerClock::new();
        let waiting_clock = clock.clone();
        let work = async move {
            tokio::time::sleep(Duration::from_secs(40)).await;
            drop(waiting_clock.downstream());
            futures::future::pending::<()>().await;
        };
        let started = Instant::now();
        assert_eq!(clock.limit(LIMIT, work).await, None);
        assert_eq!(started.elapsed(), LIMIT);
    }

    #[tokio::test(start_paused = true)]
    async fn a_listener_that_never_calls_next_times_out() {
        let clock = ListenerClock::new();
        let stuck = futures::future::pending::<()>().boxed();
        assert_eq!(clock.limit(LIMIT, stuck).await, None);
    }
}
