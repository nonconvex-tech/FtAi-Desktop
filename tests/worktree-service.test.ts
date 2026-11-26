import { beforeEach, describe, expect, it, vi } from "vitest";
import { ok, rustError } from "./helpers/rust-host";

/** worktree 的创建、清理、快照、恢复与交接经 Rust 宿主的核心插件 git；桩掉宿主协议的方法与翻译，只看调用形状与错误的本地化。 */
const remote = vi.hoisted(() => ({
  create: vi.fn(),
  removeWorktree: vi.fn(),
  snapshotState: vi.fn(),
  ensureConversationCwd: vi.fn(),
  listManaged: vi.fn(),
  handoffTargets: vi.fn(),
  handoffExecute: vi.fn(),
  handoffRecover: vi.fn(),
  handoffPrune: vi.fn(),
}));
vi.mock("@/services/rust/git.rust", () => ({ ftaiWorktree: remote }));
vi.mock("@/i18n", () => ({
  translate: (key: string, params?: Record<string, unknown>) => params ? `${key}:${JSON.stringify(params)}` : key,
}));

const { worktreeService, WorktreeError, isWorktreeDirtyError } = await import("@/services/worktree.service");

const ref = { projectPath: "/repo", worktreePath: "/wt/repo-a0c7beef", branch: "repo-a0c7beef", baseBranch: "main" };

async function caught(promise: Promise<unknown>): Promise<InstanceType<typeof WorktreeError>> {
  const error = await promise.catch((e: unknown) => e);
  expect(error).toBeInstanceOf(WorktreeError);
  return error as InstanceType<typeof WorktreeError>;
}

describe("worktree 服务", () => {
  beforeEach(() => vi.clearAllMocks());

  it("只把宿主要的字段传过去", async () => {
    remote.snapshotState.mockReturnValueOnce(ok({ status: "gone", snapshotRef: null, snapshotCommit: null, issue: null }));
    await worktreeService.snapshotState({ ...ref, worktreeId: "repo-a0c7beef" });
    expect(remote.snapshotState).toHaveBeenLastCalledWith({ projectPath: "/repo", worktreePath: "/wt/repo-a0c7beef", worktreeId: "repo-a0c7beef" });

    remote.removeWorktree.mockReturnValueOnce(ok(undefined));
    await worktreeService.remove(ref, true);
    expect(remote.removeWorktree).toHaveBeenLastCalledWith({ projectPath: "/repo", worktreePath: "/wt/repo-a0c7beef", branch: "repo-a0c7beef", force: true });

    remote.ensureConversationCwd.mockReturnValueOnce(ok("/wt/repo-a0c7beef/app"));
    expect(await worktreeService.ensureConversationCwd(ref, "/wt/repo-a0c7beef/app")).toBe("/wt/repo-a0c7beef/app");
  });

  it("有文案的错误码本地化并保留错误码；有未提交改动可被识别出来", async () => {
    remote.removeWorktree.mockRejectedValueOnce(rustError("ftai-worktree/dirty"));
    const dirty = await caught(worktreeService.remove(ref, false));
    expect(dirty.message).toBe("worktree.backend.dirty");
    expect(isWorktreeDirtyError(dirty)).toBe(true);

    remote.listManaged.mockRejectedValueOnce(rustError("ftai-git/protected-cwd"));
    expect((await caught(worktreeService.listManaged())).message).toBe("changes.git.backend.protectedCwd");
  });

  it("创建失败加上统一前缀，失败卡用的原始原因、阶段与目录名保留", async () => {
    remote.create.mockRejectedValueOnce(rustError("ftai-worktree/create-failed", { stage: "createWorktree", worktreeName: "repo-a0c7beef", detail: "fatal: invalid reference: nope" }));
    const created = await caught(worktreeService.create("/repo", "nope"));
    expect(created).toMatchObject({
      code: "ftai-worktree/create-failed",
      message: 'worktree.createFailed:{"detail":"fatal: invalid reference: nope"}',
      detail: "fatal: invalid reference: nope",
      stage: "createWorktree",
      worktreeName: "repo-a0c7beef",
    });
    expect(remote.create).toHaveBeenLastCalledWith({ projectPath: "/repo", baseBranch: "nope", includeLocalChanges: false, worktreeName: undefined, branchName: undefined });

    remote.create.mockRejectedValueOnce(rustError("ftai-worktree/local-state-file-failed", { stage: "captureLocalState", worktreeName: "repo-a0c7beef", path: "blocked.txt", detail: "EACCES" }));
    expect(await caught(worktreeService.create("/repo", "main", true))).toMatchObject({ detail: "EACCES", path: "blocked.txt", stage: "captureLocalState" });

    // 有文案的不加前缀
    remote.create.mockRejectedValueOnce(rustError("ftai-worktree/branch-exists", { worktreeName: "repo-a0c7beef" }));
    expect(await caught(worktreeService.create("/repo", "main", false, undefined, "feat"))).toMatchObject({
      message: "worktree.backend.branchExists", worktreeName: "repo-a0c7beef",
    });
  });

  it("宿主断开等传输失败显示它自己的说明", async () => {
    remote.listManaged.mockRejectedValueOnce(rustError("gateway/disconnected"));
    expect((await caught(worktreeService.listManaged())).message).toBe("gateway/disconnected");
    // 连接断开：宿主协议自己的失败，没有 details
    remote.handoffPrune.mockRejectedValueOnce(rustError("disconnected"));
    expect(await caught(worktreeService.handoffPrune([]))).toMatchObject({ code: "disconnected", message: "disconnected" });
  });

  it("交接只传会话事实；执行按帧推进度，失败带上原因与回滚结果", async () => {
    const context = { projectPath: "/repo", managedWorktreePath: "/wt/task", sourcePath: "/wt/task", taskBranch: "task" };
    remote.handoffTargets.mockReturnValueOnce(ok({ source: {}, sourceIssue: null, targets: [] }));
    await worktreeService.handoffTargets({ ...context, direction: "managedToLocal" } as typeof context);
    expect(remote.handoffTargets).toHaveBeenLastCalledWith({ ...context, releaseBranch: null, releaseHead: null });

    const result = { taskBranch: "task", movedChanges: true };
    remote.handoffExecute.mockImplementationOnce(async (_params: unknown, onFrame: (frame: unknown) => void) => {
      onFrame({ kind: "progress", stage: "preflight", completed: false, movedChanges: null });
      onFrame({ kind: "progress", stage: "preflight", completed: true, movedChanges: null });
      onFrame({ kind: "completed", result });
    });
    const progress: string[] = [];
    const params = { ...context, targetPath: "/repo", direction: "managedToLocal" as const, transactionId: "handoff-1" };
    expect(await worktreeService.handoffExecute(params, (frame) => progress.push(`${frame.stage}:${frame.completed}`))).toBe(result);
    expect(progress).toEqual(["preflight:false", "preflight:true"]);

    const rollback = { attempted: true, succeeded: true, errors: [] };
    remote.handoffExecute.mockImplementationOnce(async (_params: unknown, onFrame: (frame: unknown) => void) => {
      onFrame({ kind: "failed", failure: { reason: "step-failed", stage: "applyTarget", detail: "apply failed", issue: null, rollback } });
    });
    expect(await caught(worktreeService.handoffExecute(params))).toMatchObject({ code: "step-failed", stage: "applyTarget", detail: "apply failed", rollback });

    // 连接中途断开：结果未知，抛的不是 WorktreeError，调用方保留写前意图
    remote.handoffExecute.mockImplementationOnce(async (_params: unknown, onFrame: (frame: unknown) => void) => {
      onFrame({ kind: "progress", stage: "preflight", completed: false, movedChanges: null });
      throw rustError("disconnected");
    });
    const interrupted = await worktreeService.handoffExecute(params).catch((error: unknown) => error);
    expect(interrupted).not.toBeInstanceOf(WorktreeError);
    expect(interrupted).toMatchObject({ code: "disconnected" });
    // 宿主拒绝了这次请求：翻成 WorktreeError
    remote.handoffExecute.mockRejectedValueOnce(rustError("ftai-worktree/handoff-failed", {
      reason: "preflight-failed", stage: "preflight", detail: "dirty", issue: null, rollback: null,
    }));
    expect(await caught(worktreeService.handoffExecute(params))).toMatchObject({ code: "preflight-failed" });
  });

  it("恢复失败带上原因与回滚结果", async () => {
    const rollback = { attempted: true, succeeded: false, errors: ["source rollback refused unexpected checkout"] };
    remote.handoffRecover.mockRejectedValueOnce(rustError("ftai-worktree/handoff-failed", {
      reason: "rollback-failed", stage: "verifyResult", detail: "worktree handoff recovery rollback failed", issue: null, rollback,
    }));
    expect(await caught(worktreeService.handoffRecover("handoff-1"))).toMatchObject({ code: "rollback-failed", rollback });
  });
});
