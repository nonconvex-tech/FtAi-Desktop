import { beforeEach, expect, it, vi } from "vitest";

/**
 * 服务层接 Rust 宿主的核心插件（services/rust/files.rust.ts、git.rust.ts、memory.rust.ts、personalization.rust.ts）：宿主连接换成桩，核对 0.12 的位置参数按名字传给
 * 宿主协议的方法，收一个参数对象的原样传，读出的 base64 解回字节。
 */
const host = vi.hoisted(() => ({
  request: vi.fn<(method: string, params?: unknown, signal?: AbortSignal) => Promise<unknown>>(),
  stream: vi.fn<(method: string, params: unknown, onItem: (item: unknown) => void, signal?: AbortSignal) => Promise<void>>(),
}));
vi.mock("@/services/rust/rust-client", async (original) => ({
  ...(await original<object>()),
  rustRequest: host.request,
  rustStream: host.stream,
}));

const { ftaiFiles } = await import("@/services/rust/files.rust");
const { ftaiGit, ftaiWorktree } = await import("@/services/rust/git.rust");
const { ftaiMemory } = await import("@/services/rust/memory.rust");
const { ftaiPersonalization } = await import("@/services/rust/personalization.rust");

beforeEach(() => {
  host.request.mockReset();
  host.stream.mockReset();
});

it("位置参数按名字传给宿主协议", async () => {
  host.request.mockResolvedValue(null);
  const signal = new AbortController().signal;
  await ftaiFiles.list("/repo");
  await ftaiFiles.stat("/repo/a");
  await ftaiFiles.writeText("/repo/a", "text");
  await ftaiFiles.createProjectDirectory("Demo");
  await ftaiFiles.search(["/repo"], "rea", signal);
  expect(host.request.mock.calls).toEqual([
    ["ftaiFiles.list", { path: "/repo" }],
    ["ftaiFiles.stat", { path: "/repo/a" }],
    ["ftaiFiles.writeText", { path: "/repo/a", text: "text" }],
    ["ftaiFiles.createProjectDirectory", { name: "Demo" }],
    ["ftaiFiles.search", { roots: ["/repo"], query: "rea" }, signal],
  ]);

  host.request.mockClear();
  const settings = { baseStyle: "candid", warmth: "more", enthusiasm: "default", headersAndLists: "less", emoji: "less" } as const;
  await ftaiPersonalization.get();
  await ftaiPersonalization.set(settings);
  await ftaiPersonalization.instructions();
  await ftaiPersonalization.setInstructions("先给结论");
  await ftaiMemory.list("/repo");
  await ftaiMemory.read("/repo", "pnpm");
  await ftaiMemory.delete("/repo", "pnpm");
  await ftaiMemory.clear("/repo");
  await ftaiMemory.list({ scope: "account" });
  await ftaiMemory.accountInfo();
  await ftaiMemory.isAutoConsolidateEnabled();
  await ftaiMemory.setAutoConsolidateEnabled(false);
  await ftaiMemory.previewConsolidation({ scope: "account" });
  await ftaiMemory.applyConsolidation("preview-1");
  await ftaiMemory.cancelConsolidation("preview-1");
  expect(host.request.mock.calls).toEqual([
    ["ftaiPersonalization.get"],
    ["ftaiPersonalization.set", { settings }],
    ["ftaiPersonalization.instructions"],
    ["ftaiPersonalization.setInstructions", { content: "先给结论" }],
    ["ftaiMemory.list", { project: "/repo" }],
    ["ftaiMemory.read", { project: "/repo", name: "pnpm" }],
    ["ftaiMemory.delete", { project: "/repo", name: "pnpm" }],
    ["ftaiMemory.clear", { project: "/repo" }],
    ["ftaiMemory.list", { scope: "account" }],
    ["ftaiMemory.accountInfo"],
    ["ftaiMemory.isAutoConsolidateEnabled"],
    ["ftaiMemory.setAutoConsolidateEnabled", { enabled: false }],
    ["ftaiMemory.previewConsolidation", { scope: "account" }],
    ["ftaiMemory.applyConsolidation", { previewId: "preview-1" }],
    ["ftaiMemory.cancelConsolidation", { previewId: "preview-1" }],
  ]);

  const controller = new AbortController();
  host.stream.mockResolvedValueOnce();
  const onFrame = vi.fn();
  await ftaiFiles.watch([{ path: "/repo", recursive: true }], onFrame, controller.signal);
  expect(host.stream).toHaveBeenCalledWith("ftaiFiles.watch", { targets: [{ path: "/repo", recursive: true }] }, onFrame, controller.signal);
});

it("读出的 base64 解回字节", async () => {
  const bytes = new Uint8Array([0, 1, 2, 250, 255]);
  host.request.mockResolvedValueOnce({ data: Buffer.from(bytes).toString("base64") });
  const { data } = await ftaiFiles.read("/repo/a.bin");
  expect(host.request).toHaveBeenCalledWith("ftaiFiles.read", { path: "/repo/a.bin" });
  expect(data).toBeInstanceOf(Uint8Array);
  expect([...data]).toEqual([...bytes]);
});

it("git 与 worktree：只收路径或 id 的按名字传，参数对象原样传", async () => {
  host.request.mockResolvedValue(null);
  const page = { cwd: "/repo", scope: "unstaged" as const, offset: 0, limit: 50 };
  await ftaiGit.probe("/repo");
  await ftaiGit.statusPage(page);
  await ftaiWorktree.eligibility("/repo");
  await ftaiWorktree.forceRemoveDir("/wt/a");
  await ftaiWorktree.listManaged();
  await ftaiWorktree.handoffRecover("handoff-1");
  await ftaiWorktree.handoffPrune(["handoff-1"]);
  expect(host.request.mock.calls).toEqual([
    ["ftaiGit.probe", { cwd: "/repo" }],
    ["ftaiGit.statusPage", page],
    ["ftaiWorktree.eligibility", { projectPath: "/repo" }],
    ["ftaiWorktree.forceRemoveDir", { worktreePath: "/wt/a" }],
    ["ftaiWorktree.listManaged"],
    ["ftaiWorktree.handoffRecover", { transactionId: "handoff-1" }],
    ["ftaiWorktree.handoffPrune", { knownTransactionIds: ["handoff-1"] }],
  ]);
});
