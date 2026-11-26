import { beforeEach, expect, it, vi } from "vitest";
import { fileWatchService } from "@/services/file-watch.service";

/** 一次打开的监听流：测试逐帧推送、让它断开，代替宿主协议的 `ftaiFiles.watch`。 */
interface Opened {
  targets: unknown;
  signal: AbortSignal;
  push(frame: unknown): void;
  fail(error: unknown): void;
}

const state = vi.hoisted(() => ({ opened: [] as Opened[] }));
vi.mock("@/services/rust/files.rust", () => ({
  ftaiFiles: {
    watch: (targets: unknown, onFrame: (frame: unknown) => void, signal: AbortSignal) => new Promise<void>((_resolve, reject) => {
      signal.addEventListener("abort", () => { reject(new DOMException("aborted", "AbortError")); });
      state.opened.push({ targets, signal, push: onFrame, fail: reject });
    }),
  },
}));
beforeEach(() => {
  state.opened = [];
});

const tick = () => new Promise((resolve) => { setTimeout(resolve, 0); });

it("就位后才返回；每批变化回调一次，断开后重开，重开后的 ready 补一次空通知", async () => {
  const changes: string[][] = [];
  const watching = fileWatchService.watch([{ path: "/repo", recursive: true }, { path: "" }], (paths) => { changes.push(paths); });
  await tick();
  expect(state.opened).toHaveLength(1);
  expect(state.opened[0]!.targets).toEqual([{ path: "/repo", recursive: true }]);

  state.opened[0]!.push({ kind: "ready" });
  const stop = await watching;
  state.opened[0]!.push({ kind: "changed", paths: ["/repo/a.ts"] });
  // 宿主重启：流断开，退避后重开，新流就位时补一次
  state.opened[0]!.fail(new Error("disconnected"));
  await vi.waitFor(() => { expect(state.opened).toHaveLength(2); }, { timeout: 2000 });
  state.opened[1]!.push({ kind: "ready" });
  expect(changes).toEqual([["/repo/a.ts"], []]);

  await stop();
  expect(state.opened[1]!.signal.aborted).toBe(true);
  state.opened[1]!.push({ kind: "changed", paths: ["/repo/b.ts"] });
  expect(changes).toHaveLength(2);
});

it("就位前失败时拒绝，不再重开", async () => {
  const watching = fileWatchService.watch([{ path: "/repo" }], () => {});
  await tick();
  state.opened[0]!.fail(new Error("invalid path"));
  await expect(watching).rejects.toThrow("invalid path");
  await new Promise((resolve) => { setTimeout(resolve, 700); });
  expect(state.opened).toHaveLength(1);
});

it("没有有效目标时不开流", async () => {
  const stop = await fileWatchService.watch([{ path: "" }], () => {});
  await stop();
  expect(state.opened).toHaveLength(0);
});
