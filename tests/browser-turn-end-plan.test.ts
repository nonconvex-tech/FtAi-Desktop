/**
 * 轮末收尾的规则（照 Codex，另加两条保护用户的）：一轮正常做完时，这一轮 agent 用过的 agent 标签关掉，除非显示给用户过、
 * 标成「交付」或这一轮标成「交接」；用户的标签只释放；这一轮没被用到的标签不动。
 *
 * - 「这一轮用过」：标签最近一次被 agent 操作的轮次就是结束的这一轮。
 * - 显示给用户过（模型要求显示，或在右栏里显示过）：此后哪一轮结束都不关，模型的标记改变不了这一点。
 * - 交付：从此算普通标签，之后哪一轮结束都不关。
 * - 交接：只管打标记的那一轮；之后某一轮又被用到、那一轮没再标，就在那一轮结束时关掉。
 * - 这一轮没做完（用户停止、出错、宿主退出）：一个都不关，用过的只释放。
 * - 用户开的标签、没有来源记录的旧标签（按用户的算）永远不关，被用过就只释放。
 */
import { describe, expect, it } from "vitest";
import { planTurnEnd, type BrowserTurnEndTab } from "@/lib/browser/agent/browser-tab-lease.ts";

const ENDING = "s1:3";
const EARLIER = "s1:2";

function tab(tabId: string, patch: Partial<BrowserTurnEndTab> = {}): BrowserTurnEndTab {
  return { tabId, openedBy: "agent", turnId: ENDING, keep: undefined, displayed: undefined, ...patch };
}

/** 关与释放各自排好序再比，免得把顺序当成规则的一部分。 */
function sorted(plan: { close: readonly string[]; release: readonly string[] }) {
  return { close: [...plan.close].sort(), release: [...plan.release].sort() };
}

describe("这一轮 agent 用过的 agent 标签", () => {
  it("没有标记：关掉", () => {
    expect(sorted(planTurnEnd([tab("a")], ENDING, true))).toEqual({ close: ["a"], release: [] });
  });

  it("这一轮标成交付：留下，只释放", () => {
    expect(sorted(planTurnEnd([tab("a", { keep: { purpose: "deliverable", turnId: ENDING } })], ENDING, true)))
      .toEqual({ close: [], release: ["a"] });
  });

  it("更早的一轮标成交付、这一轮又被用到：仍留下（交付之后算普通标签）", () => {
    expect(sorted(planTurnEnd([tab("a", { keep: { purpose: "deliverable", turnId: "s1:1" } })], ENDING, true)))
      .toEqual({ close: [], release: ["a"] });
  });

  it("这一轮标成交接：留下，只释放", () => {
    expect(sorted(planTurnEnd([tab("a", { keep: { purpose: "handoff", turnId: ENDING } })], ENDING, true)))
      .toEqual({ close: [], release: ["a"] });
  });

  it("上一轮标成交接、这一轮又被用到但没再标：关掉", () => {
    expect(sorted(planTurnEnd([tab("a", { keep: { purpose: "handoff", turnId: EARLIER } })], ENDING, true)))
      .toEqual({ close: ["a"], release: [] });
  });
});

describe("显示给用户过的 agent 标签：不关，只释放", () => {
  it.each([
    ["没有标记", {}],
    ["上一轮标成交接、这一轮没再标", { keep: { purpose: "handoff" as const, turnId: EARLIER } }],
    ["这一轮标成交接", { keep: { purpose: "handoff" as const, turnId: ENDING } }],
  ])("%s", (_label, patch) => {
    expect(sorted(planTurnEnd([tab("a", { displayed: true, ...patch })], ENDING, true))).toEqual({ close: [], release: ["a"] });
  });
});

describe("这一轮没做完（用户停止、出错、宿主退出）：一个都不关", () => {
  it("用过的标签不论是谁开的、有没有标记，都只释放；没用到的不动", () => {
    const plan = planTurnEnd([
      tab("t1"),
      tab("t2", { keep: { purpose: "handoff", turnId: EARLIER } }),
      tab("u", { openedBy: "user" }),
      tab("old", { turnId: undefined }),
    ], ENDING, false);
    expect(sorted(plan)).toEqual({ close: [], release: ["t1", "t2", "u"] });
  });
});

describe("这一轮没被用到的标签：不动", () => {
  it.each([
    ["已释放（上一轮结束后）", { turnId: undefined }],
    ["没有轮次（null）", { turnId: null }],
    ["记的是别的轮次", { turnId: EARLIER }],
    ["上一轮标成交接", { turnId: undefined, keep: { purpose: "handoff" as const, turnId: EARLIER } }],
    ["上一轮标成交付", { turnId: undefined, keep: { purpose: "deliverable" as const, turnId: EARLIER } }],
  ])("agent 标签，%s", (_label, patch) => {
    expect(sorted(planTurnEnd([tab("a", patch)], ENDING, true))).toEqual({ close: [], release: [] });
  });

  it("用户的标签这一轮没被用到", () => {
    expect(sorted(planTurnEnd([tab("u", { openedBy: "user", turnId: undefined })], ENDING, true))).toEqual({ close: [], release: [] });
  });
});

describe("用户的标签与没有来源记录的旧标签：永远不关", () => {
  it.each([
    ["用户开的，没有标记", { openedBy: "user" as const }],
    ["用户开的，标了交接", { openedBy: "user" as const, keep: { purpose: "handoff" as const, turnId: ENDING } }],
    ["用户开的，上一轮标了交接", { openedBy: "user" as const, keep: { purpose: "handoff" as const, turnId: EARLIER } }],
    ["没有来源记录", { openedBy: undefined }],
  ])("这一轮被用过，%s：只释放", (_label, patch) => {
    expect(sorted(planTurnEnd([tab("u", patch)], ENDING, true))).toEqual({ close: [], release: ["u"] });
  });
});

describe("一个对话的多个标签", () => {
  it("开了 3 个、只标 1 个交付：另外 2 个关掉，标了的留下；用户的页只释放；上一轮的不动", () => {
    const plan = planTurnEnd([
      tab("t1"),
      tab("t2", { keep: { purpose: "deliverable", turnId: ENDING } }),
      tab("t3"),
      tab("u", { openedBy: "user" }),
      tab("old", { turnId: undefined }),
    ], ENDING, true);
    expect(sorted(plan)).toEqual({ close: ["t1", "t3"], release: ["t2", "u"] });
  });

  it("关与释放不重叠，也不出现没给过的标签", () => {
    const tabs = [tab("t1"), tab("t2", { keep: { purpose: "handoff", turnId: ENDING } }), tab("u", { openedBy: "user" })];
    const plan = planTurnEnd(tabs, ENDING, true);
    expect(plan.close.filter((id) => plan.release.includes(id))).toEqual([]);
    expect([...plan.close, ...plan.release].every((id) => tabs.some((item) => item.tabId === id))).toBe(true);
  });
});

describe("边界", () => {
  it("没有标签", () => {
    expect(sorted(planTurnEnd([], ENDING, true))).toEqual({ close: [], release: [] });
  });

  it("结束的轮次为空：什么都不做（空串不能匹配到没有轮次的标签）", () => {
    expect(sorted(planTurnEnd([tab("a", { turnId: "" }), tab("b", { turnId: null }), tab("c", { turnId: undefined })], "", true)))
      .toEqual({ close: [], release: [] });
  });
});
