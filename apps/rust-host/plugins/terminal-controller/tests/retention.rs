//! 输出跟随者（由 0.12 的 `stream.test.ts` 翻译）。

mod common;

use common::spin;
use ftai_plugin_terminal_controller::follower::TerminalFollower;
use ftai_plugin_terminal_controller::types::TerminalFrame;
use futures::StreamExt;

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
