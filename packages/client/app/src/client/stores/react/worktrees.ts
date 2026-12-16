import { createStore } from "zustand/vanilla";
import {
  WorktreeError,
  worktreeNeedsAttention,
  type worktreeService,
  type WorktreeHandoffContext,
  type WorktreeHandoffPreflight,
  type ManagedWorktree,
} from "@/services/worktree.service";
import type { gitService } from "@/services/git.service";
import type { ChatService } from "@/services/chat.service";
import type { ReactWorkspace } from "./workspace";
import type {
  Session,
  WorktreeDisplacedCheckout,
  WorktreeHandoffDirection,
  WorktreeHandoffTransaction,
  WorktreeHandoffMilestone,
  WorktreeHandoffFailure,
} from "@/types";
import {
  worktreeActiveWorkspace,
  resolveSessionWorkspace,
  isPathWithin,
} from "@/lib/workspace";
import {
  createWorktreeHandoffTransaction,
  finalizeWorktreeHandoff,
  worktreeHandoffDirection,
  worktreeHandoffTopology,
} from "@/lib/worktree-handoff";
import {
  createWorktreeHandoffMilestone,
  applyWorktreeHandoffProgress,
  completeWorktreeHandoffMilestone,
  failWorktreeHandoffMilestone,
  rollbackWorktreeHandoffMilestone,
} from "@/lib/worktree-handoff-milestone";
import { displayFileName } from "@/lib/path-display";
import { logger } from "@/lib/logger";
import { genId } from "@/lib/utils";
import { createSendWorktree } from "./send-worktree";

export interface WorktreeServices {
  worktree: typeof worktreeService;
  git: Pick<typeof gitService, "comparisonOptions">;
  chat: Pick<ChatService, "switchWorkingDirectory">;
}
interface WorktreeHost {
  ready(): boolean;
  busy(id: string): boolean;
  t(key: string, params?: Record<string, unknown>): string;
  /** 从标题栏给已有对话建好工作树（埋点用）。 */
  onWorktreeCreated?(): void;
  /** 一次交接完成并落盘（埋点用）。 */
  onHandoff?(direction: WorktreeHandoffDirection): void;
}
/** 里程碑卡片只需要事务的这几项；预检未通过时没有事务，只凭它们画失败卡片。 */
type MilestoneSubject = Pick<
  WorktreeHandoffTransaction,
  "id" | "milestoneMessageId" | "startedAt" | "sourcePath" | "targetPath" | "direction" | "failure"
>;
function checkout(value?: WorktreeDisplacedCheckout) {
  return value?.kind === "branch"
    ? { releaseBranch: value.branch }
    : value?.kind === "detached"
      ? { releaseHead: value.head }
      : {};
}
function failure(error: unknown): WorktreeHandoffFailure {
  return error instanceof WorktreeError
    ? {
        code: error.code,
        detail: error.detail,
        stage: error.stage,
        issue: error.issue,
        rollback: error.rollback,
      }
    : {
        code: "worktree_handoff_recovery_failed",
        detail: error instanceof Error ? error.message : String(error),
      };
}

/** 交接意图先落盘，再执行宿主 Git 事务；未知结果保留 marker，恢复确认前始终阻止发送。 */
export function createWorktrees(
  workspace: ReactWorkspace,
  services: WorktreeServices,
  host: WorktreeHost,
) {
  const store = createStore(() => ({
    pending: new Set<string>(),
    errors: new Map<string, unknown>(),
    orphans: [] as ManagedWorktree[],
    orphanNotice: false,
  }));
  const releases = new Set<() => void>();
  const send = createSendWorktree(workspace, services.worktree, host.t, host.onWorktreeCreated);
  let disposed = false;
  let orphanRequest = 0;
  const available = (id: string) => {
    const session = workspace.getSession(id);
    return (
      !disposed &&
      host.ready() &&
      !!session &&
      !session.archived &&
      !session.ephemeralKind &&
      !host.busy(id) &&
      !store.getState().pending.has(id)
    );
  };
  function context(session: Session): WorktreeHandoffContext {
    const binding = session.worktree;
    if (!binding) throw new Error("worktree_handoff_session_missing");
    const active = worktreeActiveWorkspace(session);
    return {
      projectPath: binding.projectPath,
      managedWorktreePath: binding.path,
      sourcePath: active.kind === "managed" ? binding.path : active.path,
      taskBranch: binding.branch,
      ...checkout(
        active.kind === "local" ? active.displacedCheckout : undefined,
      ),
    };
  }
  const same = (a: string, b: string) =>
    isPathWithin(a, b) && isPathWithin(b, a);
  async function targets(id: string) {
    const session = workspace.getSession(id);
    if (!session) throw new Error("worktree_handoff_session_missing");
    const binding = session.worktree;
    if (!binding) throw new Error("worktree_handoff_session_missing");
    const result = await services.worktree.handoffTargets(context(session));
    const active = worktreeActiveWorkspace(session);
    return {
      ...result,
      targets: result.targets.filter((target) =>
        active.kind === "managed"
          ? !target.workspace.isManaged
          : same(target.workspace.path, binding.path),
      ),
    };
  }
  function preflight(
    id: string,
    path: string,
    release?: WorktreeDisplacedCheckout,
  ): Promise<WorktreeHandoffPreflight> {
    const session = workspace.getSession(id);
    if (!session) throw new Error("worktree_handoff_session_missing");
    const direction = worktreeHandoffDirection(session, path);
    if (!direction) throw new Error("worktree_handoff_target_is_active");
    return services.worktree.handoffPreflight({
      ...context(session),
      ...checkout(release),
      targetPath: path,
      direction,
    });
  }
  function milestone(
    id: string,
    transaction: MilestoneSubject,
    update?: (value: WorktreeHandoffMilestone) => WorktreeHandoffMilestone,
  ) {
    if (disposed) return;
    const source = workspace.getSession(id);
    if (!source) return;
    const fallback: WorktreeHandoffMilestone = {
      transactionId: transaction.id,
      source: {
        path: transaction.sourcePath,
        name: displayFileName(transaction.sourcePath),
        kind: same(transaction.sourcePath, source.worktree?.path ?? "")
          ? "managed"
          : "external",
      },
      target: {
        path: transaction.targetPath,
        name: displayFileName(transaction.targetPath),
        kind:
          transaction.direction === "localToManaged" ? "managed" : "external",
      },
      taskBranch: source.worktree?.branch ?? "",
      movedChanges: false,
      status: transaction.failure ? "recovering" : "running",
      currentStage: "preflight",
      completedStages: [],
      startedAt: transaction.startedAt,
      updatedAt: Date.now(),
      failure: transaction.failure,
    };
    workspace.updateMessages(id, (messages) => {
      const existing = messages.find(
        (m) => m.id === transaction.milestoneMessageId,
      );
      const value =
        existing?.systemNote?.kind === "worktreeHandoff"
          ? existing.systemNote.handoff
          : fallback;
      const next = {
        id: transaction.milestoneMessageId,
        sessionId: id,
        role: "system" as const,
        content: "",
        status: "done" as const,
        createdAt: existing?.createdAt ?? transaction.startedAt,
        systemNote: {
          kind: "worktreeHandoff" as const,
          handoff: update ? update(value) : value,
        },
      };
      return existing
        ? messages.map((m) => (m.id === next.id ? next : m))
        : [...messages, next];
    });
  }
  function setMarker(
    id: string,
    transaction: WorktreeHandoffTransaction | undefined,
  ) {
    const current = workspace.getSession(id)?.worktree;
    if (current && !disposed)
      workspace.bindWorktree(id, { ...current, handoff: transaction });
  }
  const matches = (id: string, transaction: WorktreeHandoffTransaction) =>
    !disposed &&
    workspace.getSession(id)?.worktree?.handoff?.id === transaction.id;
  async function switchCwd(id: string) {
    const session = workspace.getSession(id);
    if (!session || disposed) return;
    try {
      await services.chat.switchWorkingDirectory(
        id,
        resolveSessionWorkspace(session, []).cwd,
      );
    } catch (error) {
      logger.warn("[react:worktrees] host cwd alignment failed", {
        sessionId: id,
        error,
      });
    }
  }
  /** 会话的新绑定已落盘后通知宿主删除事务记录；失败只记日志，宿主启动时会按已知事务清理。 */
  function acknowledgeTransaction(id: string, transactionId: string) {
    return services.worktree.handoffAcknowledge(transactionId).catch((error) =>
      logger.warn("[react:worktrees] acknowledge failed", {
        sessionId: id,
        transactionId,
        error,
      }),
    );
  }
  async function acknowledge(id: string, transactionId: string) {
    if (disposed) return;
    await acknowledgeTransaction(id, transactionId);
    await switchCwd(id);
  }
  /** 把交接结果写进会话的 worktree 绑定；displacedCheckout 缺省时沿用事务里记的。 */
  function commitHandoff(
    id: string,
    transaction: WorktreeHandoffTransaction,
    displacedCheckout?: WorktreeDisplacedCheckout,
  ) {
    const draft = structuredClone(workspace.getSession(id)!);
    if (!finalizeWorktreeHandoff(draft, transaction, displacedCheckout))
      throw new Error("worktree_handoff_session_commit_failed");
    workspace.bindWorktree(id, draft.worktree);
  }
  async function run(
    id: string,
    work: () => Promise<boolean>,
    startup = false,
  ) {
    if (
      disposed ||
      (!startup && !available(id)) ||
      store.getState().pending.has(id)
    )
      return false;
    const release = workspace.acquireOperation(id);
    if (!release) return false;
    releases.add(release);
    store.setState((s) => ({
      pending: new Set(s.pending).add(id),
      errors: new Map([...s.errors].filter(([key]) => key !== id)),
    }));
    try {
      return await work();
    } catch (error) {
      if (!disposed) {
        store.setState((s) => ({ errors: new Map(s.errors).set(id, error) }));
        logger.warn("[react:worktrees] operation failed", {
          sessionId: id,
          error,
        });
      }
      return false;
    } finally {
      release();
      releases.delete(release);
      if (!disposed)
        store.setState((s) => ({
          pending: new Set([...s.pending].filter((key) => key !== id)),
        }));
    }
  }
  async function handoff(
    id: string,
    path: string,
    releaseCheckout?: WorktreeDisplacedCheckout,
  ) {
    if (workspace.getSession(id)?.worktree?.handoff) return false;
    return run(id, async () => {
      await workspace.hostWritesSettled(id);
      if (disposed || host.busy(id)) return false;
      const source = workspace.getSession(id);
      if (!source?.worktree) return false;
      const original = structuredClone(source.worktree);
      const sourcePath = context(source).sourcePath;
      const inspection = await preflight(id, path, releaseCheckout);
      if (
        disposed ||
        host.busy(id) ||
        JSON.stringify(workspace.getSession(id)?.worktree) !==
          JSON.stringify(original) ||
        !same(context(workspace.getSession(id)!).sourcePath, sourcePath)
      )
        return false;
      if (!inspection.ready) {
        const error = new WorktreeError(
          "worktree_handoff_preflight_failed",
          inspection.issue?.code ?? "rejected",
          {
            detail: inspection.issue?.detail ?? "rejected",
            stage: "preflight",
            path: inspection.issue?.path ?? undefined,
            issue: inspection.issue ?? undefined,
            rollback: { attempted: false, succeeded: true, errors: [] },
          },
        );
        // 预检未通过时没有事务：只用预检结果画一张失败卡片。
        const tx: MilestoneSubject = {
          id: genId("handoff-rejected-"),
          milestoneMessageId: genId("m-"),
          startedAt: Date.now(),
          sourcePath,
          targetPath: path,
          direction: worktreeHandoffDirection(source, path)!,
        };
        milestone(id, tx, () =>
          failWorktreeHandoffMilestone(
            createWorktreeHandoffMilestone(tx, inspection),
            failure(error),
            Date.now(),
            false,
          ),
        );
        await workspace.flushLocal();
        throw error;
      }
      const transaction = createWorktreeHandoffTransaction({
        id: genId("handoff-"),
        milestoneMessageId: genId("m-"),
        session: workspace.getSession(id)!,
        preflight: inspection,
        releaseCheckout,
        startedAt: Date.now(),
      });
      if (!transaction) throw new Error("worktree_handoff_transaction_invalid");
      setMarker(id, transaction);
      milestone(id, transaction, () =>
        createWorktreeHandoffMilestone(transaction, inspection),
      );
      try {
        await workspace.flushLocal();
      } catch (error) {
        if (matches(id, transaction)) {
          workspace.bindWorktree(id, original);
          workspace.updateMessages(id, (messages) =>
            messages.filter((m) => m.id !== transaction.milestoneMessageId),
          );
        }
        throw error;
      }
      if (!matches(id, transaction)) return false;
      logger.info("[react:worktrees] handoff started", {
        sessionId: id,
        transactionId: transaction.id,
        sourcePath,
        targetPath: path,
      });
      try {
        const result = await services.worktree.handoffExecute(
          {
            ...context(workspace.getSession(id)!),
            ...checkout(transaction.releaseCheckout),
            targetPath: path,
            direction: transaction.direction,
            transactionId: transaction.id,
          },
          (progress) => {
            if (matches(id, transaction))
              milestone(id, transaction, (value) =>
                applyWorktreeHandoffProgress(value, progress, Date.now()),
              );
          },
        );
        if (!matches(id, transaction)) return false;
        commitHandoff(id, transaction, result.displacedCheckout);
        milestone(id, transaction, (value) =>
          completeWorktreeHandoffMilestone(value, result, Date.now()),
        );
        try {
          await workspace.flushLocal();
        } catch (error) {
          setMarker(id, transaction);
          throw error;
        }
        await acknowledge(id, transaction.id);
        host.onHandoff?.(transaction.direction);
        logger.info("[react:worktrees] handoff completed", {
          sessionId: id,
          transactionId: transaction.id,
          targetPath: path,
        });
        return true;
      } catch (error) {
        if (disposed) return false;
        const problem = failure(error);
        const rollback =
          error instanceof WorktreeError ? error.rollback : undefined;
        const known = !!rollback && (!rollback.attempted || rollback.succeeded);
        transaction.failure = problem;
        setMarker(id, known ? undefined : transaction);
        milestone(id, transaction, (value) =>
          failWorktreeHandoffMilestone(value, problem, Date.now(), !known),
        );
        await workspace.flushLocal();
        if (known) await acknowledgeTransaction(id, transaction.id);
        throw error;
      }
    });
  }
  async function recover(id: string, startup = false) {
    return run(
      id,
      async () => {
        const binding = workspace.getSession(id)?.worktree;
        const transaction = binding?.handoff;
        if (!binding || !transaction) return false;
        const original = structuredClone(binding);
        const oldMessage = workspace.messages
          .get(id)
          .find((m) => m.id === transaction.milestoneMessageId);
        milestone(id, transaction);
        try {
          const recovery = await services.worktree.handoffRecover(
            transaction.id,
          );
          if (!matches(id, transaction)) return false;
          let completed = recovery.status === "completed" && !!recovery.result;
          let rolledBack = recovery.status === "rolledBack";
          if (!completed && !rolledBack) {
            const inspected = await services.worktree.handoffPreflight({
              ...context(workspace.getSession(id)!),
              sourcePath: transaction.sourcePath,
              targetPath: transaction.targetPath,
              direction: transaction.direction,
              ...checkout(transaction.releaseCheckout),
            });
            if (!matches(id, transaction)) return false;
            const topology = worktreeHandoffTopology(inspected, binding.branch);
            completed = topology === "target";
            rolledBack = topology === "source";
          }
          if (!completed && !rolledBack)
            throw new Error("worktree_handoff_recovery_indeterminate");
          if (completed) {
            commitHandoff(id, transaction, recovery.result?.displacedCheckout);
            milestone(id, transaction, (value) =>
              completeWorktreeHandoffMilestone(
                value,
                recovery.result ?? {
                  taskBranch: binding.branch,
                  movedChanges: value.movedChanges,
                },
                Date.now(),
              ),
            );
          } else {
            setMarker(id, undefined);
            milestone(id, transaction, (value) =>
              rollbackWorktreeHandoffMilestone(value, Date.now()),
            );
          }
          try {
            await workspace.flushLocal();
          } catch (error) {
            workspace.bindWorktree(id, original);
            if (oldMessage)
              workspace.updateMessages(id, (messages) =>
                messages.map((m) => (m.id === oldMessage.id ? oldMessage : m)),
              );
            throw error;
          }
          if (completed) await acknowledge(id, transaction.id);
          else await acknowledgeTransaction(id, transaction.id);
          return true;
        } catch (error) {
          if (!disposed) {
            transaction.failure = failure(error);
            setMarker(id, transaction);
            milestone(id, transaction, (value) =>
              failWorktreeHandoffMilestone(
                value,
                transaction.failure!,
                Date.now(),
                true,
              ),
            );
            await workspace.flushLocal().catch((persistError) =>
              logger.warn("[react:worktrees] recovery persistence failed", {
                sessionId: id,
                persistError,
              }),
            );
          }
          throw error;
        }
      },
      startup,
    );
  }
  async function refreshOrphans(notify = false) {
    const version = ++orphanRequest;
    try {
      const managed = await services.worktree.listManaged();
      if (disposed || version !== orphanRequest) return;
      const active = new Set(
        [...workspace.store.getState().sessions.values()]
          .filter((s) => !s.archived)
          .flatMap((s) => (s.worktree ? [s.worktree.path] : [])),
      );
      const orphans = managed.filter((item) =>
        worktreeNeedsAttention(item, (path) => active.has(path)),
      );
      store.setState({ orphans, orphanNotice: notify && orphans.length > 0 });
    } catch (error) {
      if (!disposed)
        logger.warn("[react:worktrees] orphan list unavailable", { error });
    }
  }
  return {
    store,
    available,
    targets,
    preflight,
    handoff,
    recover,
    eligibility: services.worktree.eligibility,
    branches: services.git.comparisonOptions,
    create(
      id: string,
      baseBranch: string,
      includeLocalChanges: boolean,
      branchName: string,
    ) {
      if (
        workspace.getSession(id)?.worktree ||
        workspace.getSession(id)?.worktreeCreationFailure
      )
        return Promise.resolve(false);
      return run(id, async () => {
        const ok = await send.create(
          id,
          { baseBranch, fromLocalState: includeLocalChanges, branchName },
          undefined,
          undefined,
          () => !disposed && !workspace.getSession(id)?.archived,
        );
        if (ok) await switchCwd(id);
        return ok;
      });
    },
    async initialize() {
      for (const session of workspace.store.getState().sessions.values())
        if (session.worktree?.handoff && !disposed)
          await recover(session.id, true);
      if (disposed) return;
      const known = [...workspace.store.getState().sessions.values()].flatMap(
        (s) => (s.worktree?.handoff ? [s.worktree.handoff.id] : []),
      );
      await services.worktree
        .handoffPrune(known)
        .catch((error) =>
          logger.warn("[react:worktrees] prune failed", { error }),
        );
      if (!disposed) await refreshOrphans(true);
    },
    refreshOrphans,
    // 孤儿只在这里发现并提示；「去处理」打开设置的工作树页，删除与删前复核都在 worktree-settings
    dismissOrphans() {
      if (!disposed) store.setState({ orphanNotice: false });
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      orphanRequest++;
      for (const release of releases) release();
      releases.clear();
      store.setState({
        pending: new Set(),
        orphanNotice: false,
      });
    },
  };
}
export type ReactWorktrees = ReturnType<typeof createWorktrees>;
