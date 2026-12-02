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

it("没有有效目标时不开流", async () => {
  const stop = await fileWatchService.watch([{ path: "" }], () => {});
  await stop();
  expect(state.opened).toHaveLength(0);
});
