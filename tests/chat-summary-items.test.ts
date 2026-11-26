import { describe, expect, it } from "vitest";
import type { Message, TurnChangeSummary } from "@/types";
import { activeSubAgentBatch, mergeSessionArtifacts, orderSubAgents, sessionSubAgents, sessionTurnOutputs, turnOutputsKey } from "@/lib/chat-summary-items";

const message = (id: string, extra: Partial<Message>): Message => ({ id, sessionId: "s", role: "assistant", content: "", createdAt: 1, status: "done", ...extra } as Message);
const summary = (turnId: string, seq: number): TurnChangeSummary => ({ sessionId: "s", seq, recordedAt: 1, turnId, cwd: "/w", files: [], totalFiles: 0 } as unknown as TurnChangeSummary);

describe("摘要卡片的子 Agent", () => {
  it("取消息里的 subagent 记录，按派出先后，同一个只记一次", () => {
    const messages = [
      message("a", { blocks: [{ type: "subagent", sessionId: "c1", label: "查资料" }, { type: "text", text: "x" }] }),
      message("b", { blocks: [{ type: "subagent", sessionId: "c2" }, { type: "subagent", sessionId: "c1", label: "查资料" }] }),
    ];
    expect(sessionSubAgents(messages)).toEqual([{ sessionId: "c1", label: "查资料" }, { sessionId: "c2" }]);
  });

  it("进行中的在前，两组里都是新派出的在前", () => {
    const agents = [{ sessionId: "c1" }, { sessionId: "c2" }, { sessionId: "c3" }, { sessionId: "c4" }];
    const running = new Set(["c1", "c3"]);
    expect(orderSubAgents(agents, (id) => running.has(id)).map((agent) => agent.sessionId)).toEqual(["c3", "c1", "c4", "c2"]);
  });
});

describe("输入框上方还在跑的一批子 Agent", () => {
  const agents = [{ sessionId: "c1" }, { sessionId: "c2" }, { sessionId: "c3" }, { sessionId: "c4" }];
  it("从最早一个还在进行中的起，之后派出的都算，包括已结束的", () => {
    const running = new Set(["c2", "c4"]);
    expect(activeSubAgentBatch(agents, (id) => running.has(id)).map((agent) => agent.sessionId)).toEqual(["c2", "c3", "c4"]);
  });
  it("都结束了为空，这一行随之消失", () => {
    expect(activeSubAgentBatch(agents, () => false)).toEqual([]);
  });
});

describe("摘要卡片的产出", () => {
  it("只取有改动记录或交付文件的助手消息，新的一轮在前", () => {
    const first = summary("t1", 3), second = summary("t2", 9);
    const messages = [
      message("u", { role: "user" }),
      message("a1", { turnChanges: first }),
      message("a2", {}),
      message("a3", { turnChanges: second, presentedFiles: [{ seq: 8, path: "/w/report.md" }] }),
      message("a4", { presentedFiles: [] }),
    ];
    expect(sessionTurnOutputs(messages)).toEqual([
      { summary: second, presented: [{ seq: 8, path: "/w/report.md" }] },
      { summary: first, presented: [] },
    ]);
  });

  it("标识只随记录与交付变化，正文增量不改变它", () => {
    const before = [message("a", { turnChanges: summary("t1", 3), content: "a" })];
    const streamed = [message("a", { turnChanges: summary("t1", 3), content: "ab" })];
    const rerecorded = [message("a", { turnChanges: summary("t1", 5) })];
    expect(turnOutputsKey(sessionTurnOutputs(streamed))).toBe(turnOutputsKey(sessionTurnOutputs(before)));
    expect(turnOutputsKey(sessionTurnOutputs(rerecorded))).not.toBe(turnOutputsKey(sessionTurnOutputs(before)));
  });

  it("合并各轮产物：轮内顺序不变，同一个文件只留最新一轮的（Windows 分隔符视为同一个）", () => {
    const newest = [{ path: "C:\\w\\report.html", turn: 2 }, { path: "C:/w/b.pdf", turn: 2 }];
    const older = [{ path: "C:/w/report.html", turn: 1 }, { path: "C:/w/a.docx", turn: 1 }];
    expect(mergeSessionArtifacts([newest, older])).toEqual([
      { path: "C:\\w\\report.html", turn: 2 },
      { path: "C:/w/b.pdf", turn: 2 },
      { path: "C:/w/a.docx", turn: 1 },
    ]);
  });
});
