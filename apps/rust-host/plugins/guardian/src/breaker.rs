//! 连续拒绝熔断（同旧版 `GuardianRejectionCircuitBreaker`，0.12 的 breaker.ts）：模型被审查反复拒绝后还在改写重试时，停下
//! 这一轮，交还给用户。
//!
//! - 按回合计：同一回合里连续 3 次拒绝，或最近 50 次审查里有 10 次拒绝，触发一次；换了回合重新计。
//! - 只有审查模型给出的结论计数：拒绝记一次，放行清零连续计数。超时、失败、取消不是模型的结论，不计（旧版的审查失败会
//!   清零连续计数，这里不清）。

use std::collections::VecDeque;

const MAX_CONSECUTIVE_DENIALS: usize = 3;
const MAX_RECENT_DENIALS: usize = 10;
const RECENT_WINDOW: usize = 50;

/// 一个会话的计数。
#[derive(Debug, Default)]
pub struct DenialBreaker {
    turn: Option<u64>,
    consecutive: usize,
    /// 最近的审查结论，true 为拒绝，最多 [`RECENT_WINDOW`] 条。
    recent: VecDeque<bool>,
    tripped: bool,
}

impl DenialBreaker {
    /// 记一次审查模型的结论，返回这次是否触发熔断；每个回合最多触发一次。
    pub fn record(&mut self, turn: u64, denied: bool) -> bool {
        if self.turn != Some(turn) {
            *self = DenialBreaker {
                turn: Some(turn),
                ..DenialBreaker::default()
            };
        }
        self.consecutive = if denied { self.consecutive + 1 } else { 0 };
        self.recent.push_back(denied);
        if self.recent.len() > RECENT_WINDOW {
            self.recent.pop_front();
        }
        if !denied || self.tripped {
            return false;
        }
        let recent_denials = self.recent.iter().filter(|denied| **denied).count();
        self.tripped =
            self.consecutive >= MAX_CONSECUTIVE_DENIALS || recent_denials >= MAX_RECENT_DENIALS;
        self.tripped
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    // 用例移植自 0.12 的 breaker.test.ts

    fn replay(breaker: &mut DenialBreaker, turn: u64, verdicts: &[bool]) -> Vec<bool> {
        verdicts
            .iter()
            .map(|denied| breaker.record(turn, *denied))
            .collect()
    }

    #[test]
    fn three_consecutive_denials_trip_once() {
        let mut breaker = DenialBreaker::default();
        assert_eq!(
            replay(&mut breaker, 1, &[true, true, false, true, true]),
            [false; 5]
        );
        assert_eq!(
            replay(&mut breaker, 1, &[true, true, true]),
            [true, false, false]
        );
    }

    #[test]
    fn ten_of_the_last_fifty_trip() {
        let mut breaker = DenialBreaker::default();
        let alternating: Vec<bool> = (0..20).map(|index| index % 2 == 0).collect();
        let trips = replay(&mut breaker, 1, &alternating);
        assert_eq!(trips.iter().position(|tripped| *tripped), Some(18));
    }

    #[test]
    fn denials_outside_the_window_do_not_count() {
        let mut breaker = DenialBreaker::default();
        replay(
            &mut breaker,
            1,
            &[
                true, false, true, false, true, false, true, false, true, false,
            ],
        );
        replay(&mut breaker, 1, &[false; 45]);
        let later = replay(
            &mut breaker,
            1,
            &[true, false, true, false, true, false, true, false, true],
        );
        assert!(!later.contains(&true));
    }

    #[test]
    fn a_new_turn_starts_over() {
        let mut breaker = DenialBreaker::default();
        assert_eq!(
            replay(&mut breaker, 1, &[true, true, true]),
            [false, false, true]
        );
        assert_eq!(replay(&mut breaker, 2, &[true, true]), [false, false]);
        assert!(breaker.record(2, true));
    }
}
