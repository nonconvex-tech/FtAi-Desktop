import { describe, expect, it, vi } from "vitest";
import type { Message, Session } from "@/types";

vi.mock("@/i18n", () => ({
  translate: (key: string, params?: Record<string, unknown>) => params ? `${key}:${JSON.stringify(params)}` : key,
}));

const { restoreWorktreeFailureMessages } = await import("@/lib/worktree-failure");

function failedSession(overrides: Partial<NonNullable<Session["worktreeCreationFailure"]>> = {}): Session {
  return {
    id: "s1",
    worktreeCreationFailure: {
      phase: "create",
      plan: { baseBranch: "main" },
      worktreeName: "repo-a0c7beef",
      noteMessageId: "m-note",
      detail: "fatal: boom",
      request: { content: "实现登录页", userMessageId: "m-gone" },
      ...overrides,
    },
  } as unknown as Session;
}

describe("重启后补回 worktree 创建失败的消息", () => {
  it("宿主历史里没有时补回用户气泡与带重试的失败卡，气泡在前；再次打开不重复", () => {
    const session = failedSession(), messages: Message[] = [];
    expect(restoreWorktreeFailureMessages(session, messages)).toBe(true);
    expect(messages.map((message) => [message.role, message.content])).toEqual([
      ["user", "实现登录页"],
      ["system", 'worktree.createFailedCardTitle\nworktree.cardName:{"name":"repo-a0c7beef"}\nfatal: boom'],
    ]);
    expect(messages[1]).toMatchObject({ id: "m-note", systemNote: { kind: "worktreeCreateFailed" } });
    // 失败状态记下新的气泡 id，再次打开时认得
    expect(session.worktreeCreationFailure?.request?.userMessageId).toBe(messages[0]!.id);
    expect(messages[0]!.id).toBe("m-gone");
    expect(restoreWorktreeFailureMessages(session, messages)).toBe(false);
    expect(messages).toHaveLength(2);
  });

  it("从标题栏绑定失败没有原任务：只补失败卡", () => {
    const session = failedSession({ request: undefined, worktreeName: undefined }), messages: Message[] = [];
    expect(restoreWorktreeFailureMessages(session, messages)).toBe(true);
    expect(messages).toEqual([expect.objectContaining({ id: "m-note", content: "worktree.createFailedCardTitle\nfatal: boom" })]);
  });

  it("失败卡还在时气泡插到它前面", () => {
    const note = { id: "m-note", role: "system", content: "x", systemNote: { kind: "worktreeCreateFailed" } } as Message;
    const session = failedSession(), messages = [note];
    expect(restoreWorktreeFailureMessages(session, messages)).toBe(true);
    expect(messages.map((message) => message.id)).toEqual([session.worktreeCreationFailure?.request?.userMessageId, "m-note"]);
  });

  it("没有创建失败时什么也不做", () => {
    const session = { id: "s2" } as unknown as Session;
    expect(restoreWorktreeFailureMessages(session, [])).toBe(false);
  });
});
