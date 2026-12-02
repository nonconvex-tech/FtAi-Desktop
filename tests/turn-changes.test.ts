import { describe, expect, it } from "vitest";
import type { Message, TurnChangeSummary } from "@/types";
import { applyTurnOutput, assistantForTurn } from "@/lib/turn-outputs";
import { repositoryPath, turnFileTexts } from "@/lib/turn-changes";

function changes(seq: number, paths: string[]): TurnChangeSummary {
  return {
    sessionId: "s", seq, recordedAt: 0, turnId: "s:1", cwd: "/w", total: paths.length,
    files: paths.map((path) => ({ path, kind: "update", added: 1, removed: 0 })),
  };
}

function assistant(id: string, turnId: string): Message {
  return { id, sessionId: "s", role: "assistant", content: "", createdAt: 0, status: "done", turnId };
}

describe("一轮的产出挂到消息上", () => {
  it("挂在这一轮最后一条助手消息上，没有这一轮时不挂", () => {
    const messages = [assistant("a1", "s:1"), assistant("a2", "s:1"), assistant("b", "s:2")];
    expect(assistantForTurn(messages, "s:1")?.id).toBe("a2");
    expect(assistantForTurn(messages, "s:3")).toBeUndefined();
  });

  it("同一条事件重复到达不重复；改动记录以序号大的为准，交付的文件按事件累积", () => {
    const message = assistant("a", "s:1");
    applyTurnOutput(message, { kind: "changes", changes: changes(5, ["b.txt"]) });
    applyTurnOutput(message, { kind: "changes", changes: changes(3, ["a.txt"]) });
    expect(message.turnChanges?.files.map((file) => file.path)).toEqual(["b.txt"]);
    applyTurnOutput(message, { kind: "changes", changes: changes(7, []) });
    expect(message.turnChanges?.files).toEqual([]);

    const presented = (seq: number, path: string) => ({ kind: "presented" as const, seq, files: [{ seq, path }] });
    applyTurnOutput(message, presented(9, "/w/b.md"));
    applyTurnOutput(message, presented(4, "/w/a.md"));
    applyTurnOutput(message, presented(9, "/w/b.md"));
    expect(message.presentedFiles?.map((file) => file.path)).toEqual(["/w/a.md", "/w/b.md"]);
  });
});

describe("两侧内容", () => {
  it("没有文件的一侧是 null；超限优先于二进制", () => {
    expect(turnFileTexts({ before: { kind: "absent" }, after: { kind: "text", text: "x\n" } })).toEqual({ kind: "text", before: null, after: "x\n" });
    expect(turnFileTexts({ before: { kind: "binary" }, after: { kind: "oversized" } })).toEqual({ kind: "oversized" });
    expect(turnFileTexts({ before: { kind: "text", text: "" }, after: { kind: "binary" } })).toEqual({ kind: "binary" });
  });

  it("只有工作目录内的相对路径换成仓库路径", () => {
    expect(repositoryPath({ repositoryPrefix: "pkg/" }, "src/a.ts")).toBe("pkg/src/a.ts");
    expect(repositoryPath({ repositoryPrefix: "" }, "a\\b.ts")).toBe("a/b.ts");
    expect(repositoryPath({ repositoryPrefix: "" }, "/abs/a.ts")).toBeUndefined();
    expect(repositoryPath({ repositoryPrefix: "" }, "C:\\abs\\a.ts")).toBeUndefined();
    expect(repositoryPath({}, "a.ts")).toBeUndefined();
  });
});
