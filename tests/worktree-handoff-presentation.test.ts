import { test, expect } from "vitest";
import {
  worktreeHandoffFailureMessage,
  worktreeHandoffIssueMessage,
} from "@/lib/worktree-handoff-presentation.ts";
import type { WorktreeHandoffIssue } from "@/services/worktree.service.ts";

const translate = (key: string, params: Record<string, unknown> = {}) => (
  `${key}:${JSON.stringify(params)}`
);

function issue(code: string, detail: string | null = null): WorktreeHandoffIssue {
  return {
    code: code as WorktreeHandoffIssue["code"],
    path: "/repo/worktree",
    paths: ["ignored.env"],
    branch: "task",
    operation: "rebase",
    detail,
  };
}

// 每个宿主问题码都有文案由类型保证（映射表 satisfies Record<WorktreeHandoffIssueCode, string>），这里只看取参与兜底
test("预检问题按问题码本地化，探测异常带上原始错误，未知的码有稳定兜底", () => {
  expect(worktreeHandoffIssueMessage(translate, issue("target-dirty"))).toMatch(/^worktree\.handoff\.errors\.targetDirty:/);
  expect(worktreeHandoffIssueMessage(translate, issue("release-ignored-conflict"))).toContain('"paths":"ignored.env"');
  expect(worktreeHandoffIssueMessage(translate, issue("inspection-failed", "permission denied")))
    .toMatch(/^worktree\.handoff\.errors\.inspectionFailed:.*permission denied/);
  expect(worktreeHandoffIssueMessage(translate, issue("future-failure"))).toMatch(/^worktree\.handoff\.errors\.unknown:/);
  expect(worktreeHandoffIssueMessage(translate, issue("toString"))).toMatch(/^worktree\.handoff\.errors\.unknown:/);
});

test("失败优先展示预检问题，其次按宿主的失败原因、界面自己的收敛失败与阶段", () => {
  expect(worktreeHandoffFailureMessage(translate, {
    code: "rejected",
    detail: "target-dirty",
    issue: issue("target-dirty"),
  })).toMatch(/^worktree\.handoff\.errors\.targetDirty:/);
  expect(worktreeHandoffFailureMessage(translate, {
    code: "step-failed",
    detail: "apply failed",
    stage: "applyTarget",
  })).toMatch(/^worktree\.handoff\.errors\.stageFailed:/);
  expect(worktreeHandoffFailureMessage(translate, {
    code: "transaction-invalid",
    detail: "handoff transaction record does not match handoff-1",
    stage: "verifyResult",
  })).toMatch(/^worktree\.handoff\.errors\.transactionInvalid:/);
  expect(worktreeHandoffFailureMessage(translate, {
    code: "worktree_handoff_recovery_failed",
    detail: "worktree_handoff_recovery_indeterminate",
  })).toMatch(/^worktree\.handoff\.errors\.recoveryIndeterminate:/);
  expect(worktreeHandoffFailureMessage(translate, {
    code: "rollback-failed",
    detail: "worktree handoff recovery rollback failed",
    stage: "verifyResult",
    rollback: { attempted: true, succeeded: false, errors: ["restore source failed"] },
  })).toMatch(/^worktree\.handoff\.errors\.withRollbackErrors:.*recoveryRollbackFailed.*restore source failed/);
});
