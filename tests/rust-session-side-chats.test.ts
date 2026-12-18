import { describe, expect, test, vi } from "vitest";
import type { SessionCatalog } from "@/services/session.service";
import { translate } from "@/i18n";

/**
 * Rust 宿主版的会话目录与侧聊，语义同 0.12 版：侧聊按 sessions 插件的记录挡在
 * 会话列表之外，记录读到之前目录未就绪；分叉进行中来源会话新出现的分叉子会话先不列出。另有会话的联网搜索开关与数据源勾选。
 * 宿主连接换成桩：请求按方法名答复，常驻订阅记下推送的入口。
 */

const host = vi.hoisted(() => ({
  calls: [] as { method: string; params: unknown }[],
  answers: new Map<string, (params: unknown) => unknown>(),
  pushes: new Map<string, (item: unknown) => void>(),
}));

vi.mock("@/services/rust/rust-client", async (original) => ({
  ...(await original<object>()),
  rustRequest: async (method: string, params: unknown) => {
    host.calls.push({ method, params });
    const answer = host.answers.get(method);
    return answer === undefined ? null : answer(params);
  },
  rustWatch: (method: string, _params: unknown, onItem: (item: unknown) => void) => {
    host.pushes.set(method, onItem);
    return () => {};
  },
}));

const { RustHostError } = await import("@/services/rust/rust-client");
const { sessionServiceRust: sessions } = await import("@/services/rust/session.service.rust");
const { chatServiceRust: chat } = await import("@/services/rust/chat.service.rust");

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

function row(id: string, parentSessionId: string | null = null) {
  return { id, title: id, cwd: "/w", updatedAt: 0, model: null, permissionMode: null, webSearchEnabled: true, dataSourceSelections: [], contextUsage: null, parentSessionId, blank: false };
}

function pushCatalog(...rows: ReturnType<typeof row>[]): void {
  host.pushes.get("catalog.watch")!({ sessions: rows, runs: [] });
}

const ids = (catalog: SessionCatalog) => ({ sessions: catalog.sessions.map((session) => session.id), sideChats: catalog.sideChats.map((session) => session.id) });

describe("the Rust session catalog with side chats", () => {
  // 同一个文件里的用例共用服务的模块状态：目录、侧聊记录与上一次的会话列表，按顺序往下走
  let latest: SessionCatalog | undefined;
  const records = deferred<unknown>();
  host.answers.set("ftaiSessions.listSideChats", () => records.promise);
  sessions.onCatalogChanged((catalog) => { latest = catalog; });

  test("side chats leave the session list once their records are read, archived ones are not listed", async () => {
    pushCatalog(row("main"), row("side", "main"), row("side-old", "main"));
    host.pushes.get("workspace.watch")!({ workspaces: [], archivedSessionIds: ["side-old"], pinnedSessionIds: [] });
    // 记录还没读到：上次留下的侧聊会先出现在侧栏里，所以目录未就绪
    expect(latest?.ready).toBe(false);
    records.resolve([{ sessionId: "side", startSeq: 4 }, { sessionId: "side-old", startSeq: 2 }]);
    await vi.waitFor(() => { expect(latest?.ready).toBe(true); });
    expect(ids(latest!)).toEqual({ sessions: ["main"], sideChats: ["side"] });
  });

  test("a fork child that appears while forking a side chat is held back until the fork returns", async () => {
    const forked = deferred<unknown>();
    host.answers.set("ftaiSessions.forkSideChat", () => forked.promise);
    const fork = chat.forkSideChat("main");
    await vi.waitFor(() => { expect(host.calls.some((call) => call.method === "ftaiSessions.forkSideChat")).toBe(true); });
    expect(host.calls.find((call) => call.method === "ftaiSessions.forkSideChat")?.params).toEqual({ sessionId: "main" });
    // 宿主先把新会话推进目录、再返回分叉结果；别的会话分叉出的照常列出
    pushCatalog(row("main"), row("side", "main"), row("side-old", "main"), row("child", "main"), row("copy", "other"));
    expect(ids(latest!)).toEqual({ sessions: ["main", "copy"], sideChats: ["side"] });
    forked.resolve({ sessionId: "child", startSeq: 7 });
    expect(await fork).toBe("child");
    expect(ids(latest!)).toEqual({ sessions: ["main", "copy"], sideChats: ["side", "child"] });
  });

  test("a fork with nothing to fork yet says so in the interface language", async () => {
    host.answers.set("ftaiSessions.forkSideChat", () => { throw new RustHostError("session/fork-unavailable", "no completed turn"); });
    await expect(chat.forkSideChat("main")).rejects.toThrow(translate("sidePanel.sideChat.nothingToFork"));
    // 分叉结束后没有挡着的子会话
    expect(ids(latest!).sessions).toEqual(["main", "copy"]);
  });

  test("仅编辑重发的本机分叉声明接替意图，普通回答分叉没有该权限", async () => {
    host.answers.set("session.events", () => [
      { type: "turn/start", seq: 3, data: { turn: 1 } },
      { type: "turn/end", seq: 8, data: { turn: 1, reason: { kind: "completed" } } },
    ]);
    const forks = new Map<number, unknown>();
    host.answers.set("session.fork", (params) => {
      const { atSeq } = params as { atSeq: number };
      forks.set(atSeq, params);
      return { sessionId: `fork-${atSeq}` };
    });
    const source = { sessionId: "source", turnId: "source:1" };
    await chat.forkSession({ ...source, at: "before" });
    await chat.forkSession({ ...source, at: "after" });
    expect(forks.get(2)).toEqual({ sessionId: "source", atSeq: 2, forReplacement: true });
    expect(forks.get(8)).toEqual({ sessionId: "source", atSeq: 8 });
  });

  test("工作转交只降级未注册的方法，断线和不完整的结果不能视为已确认", async () => {
    host.answers.set("session.transferWork", (params) => {
      expect(params).toEqual({ sessionId: "source", targetId: "fork-2" });
      return { transferred: 3 };
    });
    const transfer = () => chat.transferWork("source", "fork-2");
    await expect(transfer()).resolves.toBe(3);
    host.answers.set("session.transferWork", () => { throw new RustHostError("unknown_method", ""); });
    await expect(transfer()).resolves.toBeUndefined();
    host.answers.set("session.transferWork", () => { throw new RustHostError("disconnected", ""); });
    await expect(transfer()).rejects.toMatchObject({ code: "disconnected" });
    host.answers.set("session.transferWork", () => ({}));
    await expect(transfer()).rejects.toBeInstanceOf(Error);
  });

  test("the web search switch and data source selections go to their plugins", async () => {
    await sessions.setWebSearchEnabled("main", false);
    await sessions.setDataSourceSelections("main", [{ sourceId: "ftshare", categoryId: null }] as never);
    expect(host.calls.slice(-2)).toEqual([
      { method: "ftaiWebSearch.setEnabled", params: { sessionId: "main", enabled: false } },
      { method: "ftaiDataSources.setSelections", params: { sessionId: "main", selections: [{ sourceId: "ftshare", categoryId: null }] } },
    ]);
  });
});
