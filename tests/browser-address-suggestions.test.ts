import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createBrowserOmnibox } from "@/stores/react/browser-omnibox";
import { browserGuestService } from "@/services/browser-guest.service";
import type { VisitSearchResult } from "@shared/browser/browser-visit";
import { browserGuestIpc } from "@shared/ipc/browser-guest";

const cleanups: (() => void)[] = [];
let pending: Array<(result: VisitSearchResult) => void>;
let online: (result: unknown) => void;
let removeFails = false;
// 桩的是 preload 桥：主进程 handler 总是回 Result 信封
const envelope = (data: unknown) => ({ ok: true, data });
const invoke = vi.fn((channel: string) => {
  if (channel === browserGuestIpc.visitSearch.channel) {
    return new Promise((resolve) => pending.push((value) => resolve(envelope(value))));
  }
  if (channel === browserGuestIpc.suggestionsQuery.channel) {
    return new Promise((resolve) => { online = (value) => resolve(envelope(value)); });
  }
  if (channel === browserGuestIpc.visitRemove.channel && removeFails) {
    return Promise.resolve({ ok: false, error: { code: "write_failed" } });
  }
  return Promise.resolve(envelope(undefined));
});
/** 结果从桥经 callResult、call 再回到组合函数要衔接几次 Promise，单个 tick 不够让它落地。 */
const settle = async () => { for (let i = 0; i < 5; i += 1) await Promise.resolve(); };
const result = (title: string): VisitSearchResult => ({ queries: [title], urls: [] });
// frecency 给一个过补全阈值的值（阈值 20）：主进程按 Places 口径算出它随候选下发，
// 渲染层据此判断能不能补全，所以 fixture 必须带上，否则补全相关用例都跑不起来。
const record = (url: string, title: string, visitCount = 9, typedCount = 3, frecency = 400) =>
  ({ url, title, visitCount, typedCount, lastVisitMs: Date.now(), frecency });
const site = (url: string, title: string): VisitSearchResult => ({ queries: [], urls: [record(url, title)] });
/** 在线联想开关；用变量而非闭包参数，测试里才能模拟用户中途关掉它。 */
let onlineEnabled = false;
const create = (enabled = false) => {
  onlineEnabled = enabled;
  const model = createBrowserOmnibox(browserGuestService, { tabId: "a", tabs: () => [], engine: () => "bing", locale: () => "zh-CN", online: () => onlineEnabled, onDeferredKey() {} });
  cleanups.push(model.dispose);
  return model;
};
beforeEach(() => {
  vi.useFakeTimers();
  pending = [];
  removeFails = false;
  invoke.mockClear();
  vi.stubGlobal("window", { electronAPI: { invoke } });
});
afterEach(() => { for (const dispose of cleanups.splice(0)) dispose(); vi.unstubAllGlobals(); vi.useRealTimers(); });

describe("地址栏异步行为", () => {
  it("下一次输入在防抖期间就作废旧响应", async () => {
    const state = create();
    state.query("v");
    await vi.advanceTimersByTimeAsync(61);
    state.query("f");
    pending[0](result("vue"));
    await settle();
    expect(state.store.getState().items.map((item) => item.title)).toEqual(["f"]);
    await vi.advanceTimersByTimeAsync(61);
    pending[1](result("ftai"));
    await settle();
    expect(state.store.getState().items.map((item) => item.title)).toEqual(["f", "ftai"]);
  });
  it("失焦/关闭后返回的响应不能重新展开建议", async () => {
    const state = create();
    state.query("v");
    await vi.advanceTimersByTimeAsync(61);
    state.close();
    pending[0](result("vue"));
    await settle();
    expect(state.store.getState().items).toEqual([]);
  });
  it("在线追加不会挤掉用户选中的末尾候选", async () => {
    const state = create(true);
    state.query("v");
    await vi.advanceTimersByTimeAsync(201);
    pending[0]({ queries: Array.from({ length: 7 }, (_, i) => `vue ${i}`), urls: [] });
    await settle();
    state.select("query:vue 6");
    online({ status: "ok", queries: ["vue online1", "vue online2", "vue online3"] });
    await settle();
    expect(state.store.getState().selectedId).toBe("query:vue 6");
    expect(state.store.getState().items.some((item) => item.id === state.store.getState().selectedId)).toBe(true);
    expect(state.store.getState().items).toHaveLength(8);
  });
  it("删除失败恢复行并保留可重试提示", async () => {
    const state = create();
    state.query("v");
    await vi.advanceTimersByTimeAsync(61);
    pending[0](result("vue"));
    await settle();
    removeFails = true;
    await state.remove(state.store.getState().items[1]);
    expect(state.store.getState().items.some((item) => item.title === "vue")).toBe(true);
    expect(state.store.getState().status).toBe("removeFailed");
  });
  it("清空输入仅查询本地最近记录，不请求在线联想", async () => {
    const state = create(true);
    state.query("");
    await vi.advanceTimersByTimeAsync(500);
    expect(invoke).toHaveBeenCalledWith(browserGuestIpc.visitSearch.channel, { query: "", recent: true });
    expect(invoke.mock.calls.some(([channel]) => channel === browserGuestIpc.suggestionsQuery.channel)).toBe(false);
  });
  it("最近记录立即查询，就绪前不能把空列表当作最终空结果", async () => {
    const state = create();
    state.query("");
    expect(pending).toHaveLength(1);
    expect(state.store.getState().localReady).toBe(false);
    pending[0](result("recent"));
    await settle();
    expect(state.store.getState().localReady).toBe(true);
    expect(state.store.getState().items.map((item) => item.title)).toEqual(["recent"]);
  });
  it("关闭后旧的最近记录响应不能令新聚焦查询提前就绪", async () => {
    const state = create();
    state.query("");
    state.close();
    state.query("");
    pending[0](result("old"));
    await settle();
    expect(state.store.getState().localReady).toBe(false);
    expect(state.store.getState().items).toEqual([]);
    pending[1]({ queries: [], urls: [] });
    await settle();
    expect(state.store.getState().localReady).toBe(true);
    expect(state.store.getState().items).toEqual([]);
  });
  it("继续输入时保留仍匹配的候选，不塌缩到只剩原词", async () => {
    const state = create();
    state.query("vue");
    pending[0]({ queries: ["vue router", "vue test"], urls: [] });
    await settle();
    expect(state.store.getState().items.map((item) => item.title)).toEqual(["vue", "vue router", "vue test"]);
    // 新一轮本地结果返回前先按新输入重新筛选：仍匹配的原地留下，不匹配的当场消失。
    state.query("vue r");
    expect(state.store.getState().items.map((item) => item.title)).toEqual(["vue r", "vue router"]);
  });
  it("连续输入命中同一目标时补全逐轮下发，不因文本相同被跳过", async () => {
    const state = create();
    state.query("f", true);
    pending[0](site("https://ftai.chat/", "FtAi"));
    await settle();
    const first = state.store.getState().completion;
    expect(first).toEqual({ input: "f", value: "ftai.chat/" });
    // 补全后接着输入，补全文本仍是 ftai.chat。若沿用裸字符串，地址栏侧的 watch 会因为值没变而收不到这一轮。
    state.query("ft", true);
    expect(state.store.getState().completion).toEqual({ input: "ft", value: "ftai.chat/" });
    expect(state.store.getState().completion).not.toBe(first);
  });
  // 补全由同步阶段（上一轮保留的历史）算出并立即写进输入框，IPC 结果晚几毫秒才到。
  // 若让晚到的结果重算，补全会在用户眼前跳成另一个域名，或直接消失却没人擦掉已写入的后缀——
  // 后者更糟：输入框显示 ftai.chat，回车走的却是首行退回后的原词搜索。
  it("补全一旦算出，晚到的历史结果不再改动它与首行", async () => {
    const state = create();
    state.query("");
    pending[0]({ queries: [], urls: [record("https://ftai.chat/", "FtAi", 10, 5)] });
    await settle();
    state.query("f", true);
    expect(state.store.getState().completion).toEqual({ input: "f", value: "ftai.chat/" });
    const pinned = state.store.getState().selectedId;
    expect(pinned).toBe("url:https://ftai.chat/");
    // 完整历史里 figma 热度远高，不锁定的话首行与补全都会被它抢走。
    pending[1]({
      queries: [],
      urls: [record("https://ftai.chat/", "FtAi", 10, 5), record("https://figma.com/", "Figma", 30, 15)],
    });
    await settle();
    expect(state.store.getState().completion).toEqual({ input: "f", value: "ftai.chat/" });
    expect(state.store.getState().selectedId).toBe(pinned);
  });
  it("下一次按键解除锁定，补全跟随新输入重新计算", async () => {
    const state = create();
    state.query("f", true);
    pending[0]({ queries: [], urls: [record("https://ftai.chat/", "FtAi", 10, 5)] });
    await settle();
    expect(state.store.getState().completion).toEqual({ input: "f", value: "ftai.chat/" });
    // 换成只有 figma 能匹配的输入：锁定若跨轮残留，这里会仍旧补出 ftai.chat。
    state.query("fi", true);
    pending[1]({ queries: [], urls: [record("https://figma.com/", "Figma", 8, 4)] });
    await settle();
    expect(state.store.getState().completion).toEqual({ input: "fi", value: "figma.com/" });
  });
  it("删除后继续输入，被删的记录不会被保留的历史带回来", async () => {
    const state = create();
    state.query("vue");
    pending[0]({ queries: ["vue router"], urls: [] });
    await settle();
    void state.remove(state.store.getState().items.find((item) => item.title === "vue router")!);
    await settle();
    state.query("vue r");
    expect(state.store.getState().items.map((item) => item.title)).toEqual(["vue r"]);
  });
  it("收起后重新查询不残留上一轮候选", async () => {
    const state = create();
    state.query("vue");
    pending[0]({ queries: ["vue router"], urls: [] });
    await settle();
    state.close();
    state.query("vue");
    expect(state.store.getState().items.map((item) => item.title)).toEqual(["vue"]);
  });
  it("在线词跟随搜索场景保留，输入成网址时丢弃", async () => {
    const state = create(true);
    state.query("vue");
    await vi.advanceTimersByTimeAsync(201);
    pending[0]({ queries: [], urls: [] });
    await settle();
    online({ status: "ok", queries: ["vue online"] });
    await settle();
    expect(state.store.getState().items.map((item) => item.title)).toEqual(["vue", "vue online"]);
    state.query("vue r");
    expect(state.store.getState().items.map((item) => item.title)).toEqual(["vue r", "vue online"]);
    state.query("https://ftai.chat");
    expect(state.store.getState().items.map((item) => item.title)).toEqual(["https://ftai.chat"]);
  });
  // 关开关是用户的显式动作，必须当场生效。原先只在「输入不可搜索」时清空在线词，
  // 而关开关时输入通常仍是可搜索的关键词，于是已经取回的联想留在列表里，回车还能选中它。
  it("关闭在线联想后重新查询，已取回的在线候选立即消失", async () => {
    const state = create(true);
    state.query("vue");
    await vi.advanceTimersByTimeAsync(201);
    pending[0]({ queries: [], urls: [] });
    await settle();
    online({ status: "ok", queries: ["vue online"] });
    await settle();
    expect(state.store.getState().items.map((item) => item.title)).toEqual(["vue", "vue online"]);
    // 地址栏在开关变化时以同样的输入重新查询：输入依旧可搜索，但联想已经关掉。
    onlineEnabled = false;
    state.query("vue", false);
    expect(state.store.getState().items.map((item) => item.title)).toEqual(["vue"]);
  });
  it("新输入与关闭都撤销待展开的最近记录", async () => {
    const state = create();
    state.query("");
    state.query("typed");
    pending[0](result("old"));
    await settle();
    expect(state.store.getState().localReady).toBe(false);
    expect(state.store.getState().items.map((item) => item.title)).toEqual(["typed"]);
    state.close();
    await vi.advanceTimersByTimeAsync(100);
    expect(pending).toHaveLength(2);
    expect(state.store.getState().localReady).toBe(false);
    expect(state.store.getState().items).toEqual([]);
  });
});
