import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createBrowserOmnibox } from "@/stores/react/browser-omnibox";
import { browserGuestService } from "@/services/browser-guest.service";
import type { VisitSearchResult } from "@shared/browser/browser-visit";
import { browserGuestIpc } from "@shared/ipc/browser-guest";

const cleanups: (() => void)[] = [];
let pending: Array<(result: VisitSearchResult) => void>;
let replayed: string[];

// 桩的是 preload 桥：主进程 handler 总是回 Result 信封
const invoke = vi.fn((channel: string) => {
  if (channel === browserGuestIpc.visitSearch.channel) {
    return new Promise((resolve) => pending.push((data) => resolve({ ok: true, data })));
  }
  return Promise.resolve({ ok: true, data: undefined });
});

const create = () => {
  const model = createBrowserOmnibox(browserGuestService, {
    tabId: "a", tabs: () => [], engine: () => "bing", locale: () => "zh-CN", online: () => false,
    onDeferredKey: (key) => replayed.push(key),
  });
  cleanups.push(model.dispose);
  return model;
};

/** 让本地候选返回并冲掉微任务，模拟「结果到达」。 */
async function resolveLocal(result: VisitSearchResult = { queries: [], urls: [] }) {
  pending[pending.length - 1](result);
  await vi.advanceTimersByTimeAsync(0);
}

beforeEach(() => {
  vi.useFakeTimers();
  pending = [];
  replayed = [];
  invoke.mockClear();
  vi.stubGlobal("window", { electronAPI: { invoke } });
});
afterEach(() => { for (const dispose of cleanups.splice(0)) dispose(); vi.unstubAllGlobals(); vi.useRealTimers(); });

describe("按键缓冲", () => {
  // 候选是异步来的：用户快速输入后立刻按方向键，方向键会落在空列表上白按一次，
  // 紧接着的回车提交的就是他并没在看的那一条。
  it("候选未就绪时先缓冲回车与下方向键，结果到达后按原顺序回放", async () => {
    const state = create();
    state.query("v");
    expect(state.deferKey("ArrowDown")).toBe(true);
    expect(state.deferKey("Enter")).toBe(true);
    expect(replayed).toEqual([]);
    await resolveLocal();
    expect(replayed).toEqual(["ArrowDown", "Enter"]);
  });

  it("候选已就绪时不再缓冲", async () => {
    const state = create();
    state.query("v");
    await resolveLocal();
    expect(state.deferKey("Enter")).toBe(false);
    expect(state.deferKey("ArrowDown")).toBe(false);
  });

  it("只缓冲会改变提交结果的键", async () => {
    const state = create();
    state.query("v");
    for (const key of ["ArrowUp", "Tab", "Escape", "Home", "Backspace"]) {
      expect(state.deferKey(key)).toBe(false);
    }
    expect(replayed).toEqual([]);
  });

  it("缓冲超过上限就无条件回放，避免结果迟迟不来时像吞掉输入", async () => {
    const state = create();
    state.query("v");
    expect(state.deferKey("Enter")).toBe(true);
    await vi.advanceTimersByTimeAsync(301);
    expect(replayed).toEqual(["Enter"]);
  });

  it("输入在等待期间变了，上一轮的按键不再回放", async () => {
    const state = create();
    state.query("v");
    expect(state.deferKey("Enter")).toBe(true);
    // 用户已经换了输入：上一轮的按键意图不再成立
    state.query("vu");
    await resolveLocal();
    await resolveLocal();
    expect(replayed).toEqual([]);
  });

  it("收起浮层后清空缓冲，不留到下次输入时突然生效", async () => {
    const state = create();
    state.query("v");
    expect(state.deferKey("Enter")).toBe(true);
    state.close();
    await resolveLocal();
    expect(replayed).toEqual([]);
  });
});
