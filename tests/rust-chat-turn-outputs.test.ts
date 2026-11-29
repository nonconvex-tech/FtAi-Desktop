import { describe, expect, test, vi } from "vitest";
import type { TurnOutput } from "@/types";
import type { StockCardSnapshot } from "@/types/stock-quote";

/**
 * Rust 宿主版对话服务的几项补齐，语义同 0.12 版：各轮的产出（改动记录等）从已交给界面的位置之后跟随会话日志，新对话等宿主上
 * 建出会话才开始；输入框的 Skill 菜单取 skills 插件列出的用户可调用的 Skill；行情卡片快照交给行情插件写进会话。
 * 宿主连接与行情插件换成桩。
 */

const host = vi.hoisted(() => ({
  calls: [] as { method: string; params: unknown }[],
  answers: new Map<string, (params: unknown) => unknown>(),
  watches: [] as { method: string; params: unknown; readParams: () => unknown; push: (item: unknown) => void }[],
  snapshots: [] as unknown[][],
  snapshotResult: { ok: true } as unknown,
}));

vi.mock("@/services/rust/rust-client", async (original) => ({
  ...(await original<object>()),
  rustRequest: async (method: string, params: unknown) => {
    host.calls.push({ method, params });
    const answer = host.answers.get(method);
    return answer === undefined ? null : answer(params);
  },
  rustWatch: (method: string, params: unknown | (() => unknown), onItem: (item: unknown) => void) => {
    const readParams = () => (typeof params === "function" ? (params as () => unknown)() : params);
    host.watches.push({ method, params: readParams(), readParams, push: onItem });
    return () => {};
  },
}));

vi.mock("@/services/rust/market.rust", () => ({
  ftaiMarket: async () => ({
    putStockCardSnapshot: async (...args: unknown[]) => {
      host.snapshots.push(args);
      return host.snapshotResult;
    },
  }),
}));

const { chatServiceRust: chat } = await import("@/services/rust/chat.service.rust");
const { chatTurnId } = await import("@/services/chat.service");

const watch = (method: string) => host.watches.filter((entry) => entry.method === method);

describe("turn outputs from the Rust host", () => {
  test("follow the session log once the session exists on the host", () => {
    host.answers.set("ftaiSessions.listSideChats", () => []);
    const outputs: [string, TurnOutput][] = [];
    const stop = chat.watchTurnOutputs("s1", (turnId, output) => outputs.push([turnId, output]));
    // 新对话：宿主上还没有这个会话，不跟随（跟随一个不存在的会话只会反复失败）
    const catalog = watch("catalog.watch")[0]!;
    catalog.push({ sessions: [], runs: [] });
    expect(watch("session.follow")).toEqual([]);
    catalog.push({ sessions: [{ id: "s1", title: null, cwd: "/w", parentSessionId: null, blank: true }], runs: [] });
    const follows = watch("session.follow");
    expect(follows.map((entry) => entry.params)).toEqual([{ sessionId: "s1", afterSeq: -1 }]);
    // 目录再变也不重复跟随
    catalog.push({ sessions: [{ id: "s1", title: "t", cwd: "/w", parentSessionId: null, blank: false }], runs: [] });
    expect(watch("session.follow")).toHaveLength(1);
    const record = { type: "plugin:ftai/workspace-changes", seq: 9, time: 5, data: { turn: 2, cwd: "/w", total: 1, files: [{ path: "a.ts", status: "modified", added: 3, deleted: 1 }] } };
    follows[0]!.push({ type: "chunk", attemptId: "x", turn: 2, step: 1, time: 0, chunk: { type: "text-delta", index: 0, text: "hi" } });
    follows[0]!.push({ type: "event", event: { type: "user/message", seq: 8, time: 4, data: {} } });
    follows[0]!.push({ type: "event", event: record });
    // 断线重连重新订阅时，游标已推进到最近收到的事件序号，不再从 -1 重放全量历史
    expect(follows[0]!.readParams()).toEqual({ sessionId: "s1", afterSeq: 9 });
    stop();
    expect(outputs).toEqual([[chatTurnId("s1", 2), {
      kind: "changes",
      changes: { sessionId: "s1", seq: 9, recordedAt: 5, turnId: chatTurnId("s1", 2), cwd: "/w", files: [{ path: "a.ts", kind: "update", added: 3, removed: 1 }], total: 1 },
    }]]);
  });

  test("advances watchTurnOutputs cursor after loadHistory completes", async () => {
    host.answers.set("ftaiSessions.listSideChats", () => []);
    host.answers.set("session.events", () => [
      { type: "user/message", seq: 1, time: 1, data: { turn: 1, text: "hi" } },
      { type: "turn/end", seq: 25, time: 2, data: { turn: 1 } },
    ]);
    const stop = chat.watchTurnOutputs("s2", () => {});
    const catalog = watch("catalog.watch")[0]!;
    catalog.push({ sessions: [{ id: "s2", title: null, cwd: "/w", parentSessionId: null, blank: false }], runs: [] });
    const follow = watch("session.follow").find((entry) => (entry.params as { sessionId: string }).sessionId === "s2")!;
    expect(follow.readParams()).toEqual({ sessionId: "s2", afterSeq: -1 });
    await chat.loadHistory({ id: "s2" } as never);
    // 历史加载写下交付位置后，后续重连直接从该位置之后跟随
    expect(follow.readParams()).toEqual({ sessionId: "s2", afterSeq: 25 });
    stop();
  });
});

describe("the composer skill menu", () => {
  test("lists the user invocable skills of the working directory", async () => {
    host.answers.set("ftaiSkills.invocable", () => [
      { name: "review", description: "Review code", path: "/w/.ftai/skills/review/SKILL.md", source: "repo" },
      { name: "notes", description: "Take notes", path: "/home/u/.ftai/skills/notes/SKILL.md", source: "user" },
    ]);
    const skills = await chat.listSkills("/w");
    expect(host.calls.at(-1)).toEqual({ method: "ftaiSkills.invocable", params: { cwd: "/w" } });
    expect(skills.map((skill) => [skill.name, skill.scope, skill.path])).toEqual([
      ["review", "repo", "/w/.ftai/skills/review/SKILL.md"],
      ["notes", "user", "/home/u/.ftai/skills/notes/SKILL.md"],
    ]);
    await chat.listSkills("");
    expect(host.calls.at(-1)).toEqual({ method: "ftaiSkills.invocable", params: {} });
  });
});

describe("stock card snapshots", () => {
  const snapshot = {
    schemaVersion: 1,
    turnId: chatTurnId("s1", 3),
    cardId: `${chatTurnId("s1", 3)}:card-0`,
    cardIndex: 0,
    capturedAtMillis: 10,
    quoteUpdatedAtMillis: 9,
    params: { symbol: "600000" },
  } as unknown as StockCardSnapshot;

  test("are written by the market plugin with the card id inside its turn", async () => {
    await chat.saveStockCardSnapshot({ id: "s1" } as never, snapshot);
    expect(host.snapshots).toEqual([["s1", {
      turn: 3,
      cardId: "card-0",
      cardIndex: 0,
      schemaVersion: 1,
      capturedAtMillis: 10,
      quoteUpdatedAtMillis: 9,
      snapshot: { params: { symbol: "600000" } },
    }]]);
  });

  test("fail when the plugin refuses and when the card is not in its turn", async () => {
    host.snapshotResult = { ok: false, error: { code: "ftai-market/not-live", message: "session is not live" } };
    await expect(chat.saveStockCardSnapshot({ id: "s1" } as never, snapshot)).rejects.toThrow("ftai-market/not-live");
    await expect(chat.saveStockCardSnapshot({ id: "s1" } as never, { ...snapshot, cardId: "elsewhere:card-0" })).rejects.toThrow("stock_card_snapshot_turn_invalid");
  });
});
