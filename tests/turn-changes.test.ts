import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { Message, TurnChangeSummary } from "@/types";
import { applyTurnOutput, assistantForTurn } from "@/lib/turn-outputs";
import { gitApplyCommand, repositoryPath, turnFilePatch, turnFileTexts } from "@/lib/turn-changes";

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
  it.each([false, true])("复制命令保留中文与 CRLF，且不修改 index（autocrlf=%s）", (autocrlf) => {
    const repo = mkdtempSync(join(tmpdir(), "ftai-copy-patch-"));
    try {
      const git = (...args: string[]) => execFileSync("git", ["-c", "user.email=t@example.com", "-c", "user.name=t", ...args], { cwd: repo, encoding: "utf8" });
      git("init", "-q");
      git("config", "core.autocrlf", String(autocrlf));
      const before = "第一行\r\n原始第二行\r\n第三行\r\n";
      const after = before.replace("原始第二行", "修改第二行");
      writeFileSync(join(repo, "中文 空格.txt"), before);
      git("add", "-A");
      git("commit", "-q", "-m", "init");
      // 快照经 git add 进入对象库，autocrlf=true 时与真实宿主一样读到 LF。
      const snapshot = (text: string) => autocrlf ? text.replaceAll("\r\n", "\n") : text;
      const patch = turnFilePatch("中文 空格.txt", "中文 空格.txt", snapshot(before), snapshot(after));
      const command = gitApplyCommand(patch);
      const bash = process.platform === "win32" ? "C:/Program Files/Git/bin/bash.exe" : "bash";
      execFileSync(bash, ["-c", command], { cwd: repo });
      expect(readFileSync(join(repo, "中文 空格.txt"), "utf8")).toBe(after);
      expect(git("diff", "--cached")).toBe("");
      expect(git("status", "--porcelain").startsWith(" M ")).toBe(true);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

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

  it("生成的补丁能在仓库根用 git apply 应用：修改、新增、删除与改名", () => {
    const repo = mkdtempSync(join(tmpdir(), "ftai-turn-patch-"));
    try {
      const git = (...args: string[]) => execFileSync("git", ["-c", "user.email=t@example.com", "-c", "user.name=t", ...args], { cwd: repo });
      git("init", "-q", "-b", "main");
      // 这个用例验证 LF 补丁本身，不能继承测试机器的 autocrlf 偏好。
      git("config", "core.autocrlf", "false");
      writeFileSync(join(repo, "edit.txt"), "a\nb\nc\n");
      writeFileSync(join(repo, "gone.txt"), "bye\n");
      writeFileSync(join(repo, "old.txt"), "same\nline\n");
      git("add", "-A");
      git("commit", "-q", "-m", "init");
      const patch = [
        turnFilePatch("edit.txt", "edit.txt", "a\nb\nc\n", "a\nB\nc\nd"),
        turnFilePatch("new.txt", "new.txt", null, "hello\n"),
        turnFilePatch("gone.txt", "gone.txt", "bye\n", null),
        turnFilePatch("old.txt", "moved.txt", "same\nline\n", "same\nline\nmore\n"),
        turnFilePatch("same.txt", "same.txt", "x\n", "x\n"),
      ].join("");
      writeFileSync(join(repo, "turn.patch"), patch);
      git("apply", "turn.patch");
      expect(readFileSync(join(repo, "edit.txt"), "utf8")).toBe("a\nB\nc\nd");
      expect(readFileSync(join(repo, "new.txt"), "utf8")).toBe("hello\n");
      expect(existsSync(join(repo, "gone.txt"))).toBe(false);
      expect(existsSync(join(repo, "old.txt"))).toBe(false);
      expect(readFileSync(join(repo, "moved.txt"), "utf8")).toBe("same\nline\nmore\n");
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });
});
