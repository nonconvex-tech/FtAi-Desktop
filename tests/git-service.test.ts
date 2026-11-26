import { beforeEach, describe, expect, it, vi } from "vitest";
import { ok, rustError } from "./helpers/rust-host";

/** 工作区 Git 经 Rust 宿主的核心插件 git；桩掉宿主协议的方法与翻译，只看调用形状与本地化。 */
const remote = vi.hoisted(() => ({
  probe: vi.fn(),
  status: vi.fn(),
  stage: vi.fn(),
  diff: vi.fn(),
  comparisonDiff: vi.fn(),
  comparisonStatusPage: vi.fn(),
  patch: vi.fn(),
  commit: vi.fn(),
  checkout: vi.fn(),
}));
vi.mock("@/services/rust/git.rust", () => ({ ftaiGit: remote }));
vi.mock("@/i18n", () => ({
  translate: (key: string, params?: Record<string, unknown>) => params ? `${key}:${JSON.stringify(params)}` : key,
}));

const { gitService, GitCheckoutBlockedError } = await import("@/services/git.service");

describe("工作区 Git 服务", () => {
  beforeEach(() => vi.clearAllMocks());

  it("查询原样返回，变更操作给出对应的成功提示", async () => {
    const status = { repoRoot: "/repo", branch: "main", changes: [], truncated: false };
    remote.status.mockReturnValueOnce(ok(status));
    expect(await gitService.status("/repo")).toEqual(status);
    expect(remote.status).toHaveBeenLastCalledWith("/repo");

    remote.stage.mockReturnValueOnce(ok(undefined));
    expect(await gitService.stage("/repo", "new.ts", "old.ts")).toEqual({ message: "changes.git.backend.staged" });
    expect(remote.stage).toHaveBeenLastCalledWith({ cwd: "/repo", path: "new.ts", oldPath: "old.ts" });
  });

  it("probe 本地化原因并保留原因本身", async () => {
    remote.probe.mockReturnValueOnce(ok({ available: false, canInitialize: true, reason: "not-initialized", repoRoot: null, watchPaths: [] }));
    expect(await gitService.probe("/tmp/x")).toMatchObject({ reason: "changes.git.backend.notInitialized", reasonCode: "not-initialized" });
  });

  it("比对没有可比对象时给出本地化原因", async () => {
    remote.comparisonStatusPage.mockReturnValueOnce(ok({
      repoRoot: "/repo", branch: "main", reference: null, emptyReason: "no-base-branch", changes: [], total: 0, nextOffset: null,
    }));
    const page = await gitService.comparisonStatusPage("/repo", "branch", undefined, 0, 50);
    expect(page).toMatchObject({ message: "changes.git.backend.noBaseBranch", total: 0 });
    expect(page).not.toHaveProperty("emptyReason");
  });

  it("截断的 diff 末尾追加提示，未跟踪的二进制文件显示占位文案", async () => {
    remote.diff.mockReturnValueOnce(ok({ kind: "text", text: "+a", truncated: true }));
    expect(await gitService.diff("/repo", "a.ts", false)).toBe("+a\nchanges.git.backend.diffTruncated\n");
    remote.comparisonDiff.mockReturnValueOnce(ok({ kind: "binary" }));
    expect(await gitService.comparisonDiff("/repo", "img.bin", "branch", "main")).toBe('changes.git.backend.binaryFile:{"path":"img.bin"}');
  });

  it("失败按错误码本地化，git 自己的报错原样显示", async () => {
    remote.patch.mockRejectedValueOnce(rustError("ftai-git/reference-not-found", { reference: "HEAD~9" }));
    await expect(gitService.patch("/repo", "branch", "HEAD~9")).rejects.toThrow('changes.git.backend.referenceNotFound:{"reference":"HEAD~9"}');
    remote.status.mockRejectedValueOnce(rustError("ftai-git/not-repository"));
    await expect(gitService.status("/repo")).rejects.toThrow("changes.git.backend.notRepository");
    remote.commit.mockRejectedValueOnce(rustError("ftai-git/command-failed", { detail: "fatal: synthetic failure" }));
    await expect(gitService.commit("/repo", "msg")).rejects.toThrow("fatal: synthetic failure");
    remote.commit.mockRejectedValueOnce(rustError("ftai-git/command-failed", { detail: "" }));
    await expect(gitService.commit("/repo", "msg")).rejects.toThrow("changes.git.operationFailed");
  });

  it("checkout 被本地改动阻止时抛 GitCheckoutBlockedError，其他失败带统一前缀", async () => {
    const files = [{ path: "src/app.vue", additions: 2, deletions: 1 }];
    remote.checkout.mockRejectedValueOnce(rustError("ftai-git/checkout-blocked", { files }));
    const error = await gitService.checkout("/repo", "feat").catch((e: unknown) => e);
    expect(error).toBeInstanceOf(GitCheckoutBlockedError);
    expect((error as InstanceType<typeof GitCheckoutBlockedError>).files).toEqual(files);

    remote.checkout.mockRejectedValueOnce(rustError("ftai-git/checkout-failed", { detail: "error: pathspec 'x' did not match" }));
    await expect(gitService.checkout("/repo", "x")).rejects.toThrow(
      `worktree.checkoutFailed:${JSON.stringify({ detail: "error: pathspec 'x' did not match" })}`,
    );
  });
});
