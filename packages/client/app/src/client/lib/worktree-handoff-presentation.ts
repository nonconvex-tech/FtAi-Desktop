import type { WorktreeHandoffIssueCode } from "@/types/host/git";
import type { WorktreeHandoffFailure } from "../types/index.ts";

type Translate = (key: string, params?: Record<string, unknown>) => string;

/** 预检问题。失败现场持久在会话的本机状态里，问题码按字符串存，查表时不假定它一定在表里。 */
type HandoffIssue = NonNullable<WorktreeHandoffFailure["issue"]>;

const ISSUE_MESSAGE_KEYS = {
  "source-not-registered": "worktree.handoff.errors.sourceNotRegistered",
  "target-not-registered": "worktree.handoff.errors.targetNotRegistered",
  "source-missing": "worktree.handoff.errors.sourceMissing",
  "target-missing": "worktree.handoff.errors.targetMissing",
  "source-not-directory": "worktree.handoff.errors.sourceNotDirectory",
  "target-not-directory": "worktree.handoff.errors.targetNotDirectory",
  "source-repository-mismatch": "worktree.handoff.errors.sourceRepositoryMismatch",
  "target-repository-mismatch": "worktree.handoff.errors.targetRepositoryMismatch",
  "source-read-only": "worktree.handoff.errors.sourceReadOnly",
  "target-read-only": "worktree.handoff.errors.targetReadOnly",
  "source-operation-in-progress": "worktree.handoff.errors.sourceOperationInProgress",
  "target-operation-in-progress": "worktree.handoff.errors.targetOperationInProgress",
  "source-unmerged": "worktree.handoff.errors.sourceUnmerged",
  "target-unmerged": "worktree.handoff.errors.targetUnmerged",
  "source-dirty-submodule": "worktree.handoff.errors.sourceDirtySubmodule",
  "target-dirty-submodule": "worktree.handoff.errors.targetDirtySubmodule",
  "target-dirty": "worktree.handoff.errors.targetDirty",
  "invalid-topology": "worktree.handoff.errors.invalidTopology",
  "source-branch-mismatch": "worktree.handoff.errors.sourceBranchMismatch",
  "task-branch-missing": "worktree.handoff.errors.taskBranchMissing",
  "task-branch-moved": "worktree.handoff.errors.taskBranchMoved",
  "task-branch-occupied": "worktree.handoff.errors.taskBranchOccupied",
  "target-ignored-conflict": "worktree.handoff.errors.targetIgnoredConflict",
  "release-branch-required": "worktree.handoff.errors.releaseBranchRequired",
  "release-checkout-ambiguous": "worktree.handoff.errors.releaseCheckoutAmbiguous",
  "release-branch-missing": "worktree.handoff.errors.releaseBranchMissing",
  "release-branch-occupied": "worktree.handoff.errors.releaseBranchOccupied",
  "release-ignored-conflict": "worktree.handoff.errors.releaseIgnoredConflict",
  "release-head-invalid": "worktree.handoff.errors.releaseHeadInvalid",
  "release-head-missing": "worktree.handoff.errors.releaseHeadMissing",
  "source-head-missing": "worktree.handoff.errors.sourceHeadMissing",
  "target-head-missing": "worktree.handoff.errors.targetHeadMissing",
  "inspection-failed": "worktree.handoff.errors.inspectionFailed",
} satisfies Record<WorktreeHandoffIssueCode, string>;

/**
 * 没有预检问题时按失败原因选文案：宿主报出的原因（`transaction-invalid` 等），以及界面自己收敛时的失败
 * （`worktree_handoff_*`，作为 detail 记下）。执行中某一步失败按阶段显示，见 worktreeHandoffFailureMessage。
 */
const FAILURE_MESSAGE_KEYS: Record<string, string> = {
  "transaction-invalid": "worktree.handoff.errors.transactionInvalid",
  "recovery-failed": "worktree.handoff.errors.recoveryFailed",
  "rollback-failed": "worktree.handoff.errors.recoveryRollbackFailed",
  worktree_handoff_recovery_indeterminate: "worktree.handoff.errors.recoveryIndeterminate",
  worktree_handoff_recovery_failed: "worktree.handoff.errors.recoveryFailed",
  worktree_handoff_session_commit_failed: "worktree.handoff.errors.sessionCommitFailed",
  worktree_handoff_transaction_invalid: "worktree.handoff.errors.transactionInvalid",
  worktree_handoff_transaction_missing: "worktree.handoff.errors.transactionMissing",
};

function lookup(table: Record<string, string>, code: string): string | undefined {
  return Object.prototype.hasOwnProperty.call(table, code) ? table[code] : undefined;
}

/** 稳定问题码由前端本地化；原始 detail 仅用于探测异常和未知兜底。 */
export function worktreeHandoffIssueMessage(
  translate: Translate,
  issue: HandoffIssue,
): string {
  const params = {
    path: issue.path ?? translate("worktree.handoff.errors.unknownPath"),
    paths: issue.paths?.join(", ") ?? issue.path ?? translate("worktree.handoff.errors.unknownPath"),
    branch: issue.branch ?? translate("worktree.handoff.errors.unknownBranch"),
    operation: issue.operation ?? translate("worktree.handoff.errors.unknownOperation"),
    detail: issue.detail ?? issue.code,
    code: issue.code,
  };
  const key = lookup(ISSUE_MESSAGE_KEYS, issue.code);
  if (key) return translate(key, params);
  return issue.detail
    ? translate("worktree.handoff.errors.unknownWithDetail", params)
    : translate("worktree.handoff.errors.unknown", params);
}

/** 持久事务错误可能没有 issue；此时按恢复错误、执行阶段和未知错误逐级兜底。 */
export function worktreeHandoffFailureMessage(
  translate: Translate,
  failure: WorktreeHandoffFailure,
): string {
  let message: string;
  if (failure.issue) {
    message = worktreeHandoffIssueMessage(translate, failure.issue);
  } else {
    const params = {
      code: failure.code,
      detail: failure.detail || failure.code,
      stage: failure.stage
        ? translate(`worktree.handoff.stages.${failure.stage}`)
        : translate("worktree.handoff.stages.unknown"),
    };
    const key = lookup(FAILURE_MESSAGE_KEYS, failure.detail) ?? lookup(FAILURE_MESSAGE_KEYS, failure.code);
    if (key) message = translate(key, params);
    else if (failure.stage) message = translate("worktree.handoff.errors.stageFailed", params);
    else {
      message = failure.detail
        ? translate("worktree.handoff.errors.unknownWithDetail", params)
        : translate("worktree.handoff.errors.unknown", params);
    }
  }
  if (failure.rollback?.attempted && !failure.rollback.succeeded && failure.rollback.errors.length) {
    return translate("worktree.handoff.errors.withRollbackErrors", {
      message,
      errors: failure.rollback.errors.join("; "),
    });
  }
  return message;
}
