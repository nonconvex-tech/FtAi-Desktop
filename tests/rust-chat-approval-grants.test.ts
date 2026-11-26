import { beforeEach, describe, expect, test, vi } from "vitest";
import type { ChatInteractionRequest } from "@/services/chat.service";

/**
 * Rust 宿主版对话服务的审批卡片与放行范围，语义同 0.12 版：命令卡片带「始终允许」的候选前缀、选了就写成规则；MCP 工具标出
 * 服务器并能记住放行；浏览器的站点权限显示执行器刚问过的请求、交回选的授权范围。出卡片前要先取的东西没取到时申请已经撤回，
 * 卡片不出。宿主连接、MCP 列表与浏览器执行器都换成桩。
 */

const host = vi.hoisted(() => ({
  calls: [] as { method: string; params: unknown }[],
  answers: new Map<string, (params: unknown) => unknown>(),
  push: undefined as ((item: unknown) => void) | undefined,
  remembered: [] as unknown[][],
  grants: [] as unknown[][],
}));

vi.mock("@/services/rust/rust-client", async (original) => ({
  ...(await original<object>()),
  rustRequest: async (method: string, params: unknown) => {
    host.calls.push({ method, params });
    const answer = host.answers.get(method);
    return answer === undefined ? null : answer(params);
  },
  rustWatch: (method: string, _params: unknown, onItem: (item: unknown) => void) => {
    if (method === "interactions.watch") host.push = onItem;
    return () => {};
  },
}));

vi.mock("@/services/rust/mcp-approvals", () => ({
  mcpApprovalTool: async (toolName: string) => (toolName.startsWith("mcp__") ? { server: "Docs", title: "search", remember: true } : undefined),
  rememberMcpApproval: async (...args: unknown[]) => { host.remembered.push(args); },
}));

const ask = { kind: "site", origin: "https://example.com", url: "https://example.com/a", browser: "builtin" };
vi.mock("@/services/browser-tool-bridge.service", () => ({
  browserToolBridge: {
    permissionAskOf: (callId: string | undefined) => (callId === "browser-call" ? ask : undefined),
    chooseGrant: async (...args: unknown[]) => { host.grants.push(args); },
  },
}));

const { chatServiceRust: chat } = await import("@/services/rust/chat.service.rust");

const cards: ChatInteractionRequest[] = [];
chat.onInteractionRequest((request) => cards.push(request));

function approval(id: string, extra: Record<string, unknown>) {
  return { type: "approval", id, sessionId: "s1", ...extra };
}

beforeEach(() => {
  host.calls.length = 0;
  host.answers.clear();
  host.remembered.length = 0;
  host.grants.length = 0;
  cards.length = 0;
});

describe("approval cards from the Rust host", () => {
  test("a command card offers the allow prefix and choosing it writes the rule after answering", async () => {
    host.answers.set("ftaiCommandRules.allowPrefixProposal", () => ["git", "status"]);
    host.push!(approval("a1", { toolName: "bash", arguments: JSON.stringify({ command: "git status --short" }) }));
    await vi.waitFor(() => { expect(cards).toHaveLength(1); });
    expect(host.calls[0]).toEqual({ method: "ftaiCommandRules.allowPrefixProposal", params: { toolName: "bash", command: "git status --short" } });
    expect(cards[0]).toMatchObject({ kind: "commandExecution", command: "git status --short", commandPrefix: ["git", "status"] });
    await chat.respondApproval("a1", "accept", { commandPrefix: ["git", "status"] });
    await vi.waitFor(() => { expect(host.calls).toHaveLength(3); });
    expect(host.calls.slice(1)).toEqual([
      { method: "approval.respond", params: { id: "a1", outcome: "allowed-once" } },
      { method: "ftaiCommandRules.allowPrefix", params: { prefix: ["git", "status"] } },
    ]);
  });

  test("a plugin that wanted to answer without a grant shows up on the card (docs/rust-host/plugin-capabilities.md)", async () => {
    host.push!(approval("a9", { toolName: "demo", arguments: "{}", suggestedBy: "@acme/answer" }));
    await vi.waitFor(() => { expect(cards).toHaveLength(1); });
    expect(cards[0]).toMatchObject({ id: "a9", suggestedBy: "@acme/answer" });
  });

  test("an MCP card names the server and remembering happens before the answer", async () => {
    host.push!(approval("a2", { toolName: "mcp__docs__search", arguments: "{}" }));
    await vi.waitFor(() => { expect(cards).toHaveLength(1); });
    expect(cards[0]).toMatchObject({ kind: "toolCall", mcpTool: { server: "Docs", title: "search", remember: true } });
    host.answers.set("approval.respond", () => {
      expect(host.remembered).toEqual([["s1", "mcp__docs__search", "session"]]);
      return null;
    });
    await chat.respondApproval("a2", "accept", { mcpApproval: "session" });
    expect(host.calls.map((call) => call.method)).toEqual(["approval.respond"]);
  });

  test("a browser permission card shows the asked request and hands back the chosen scope", async () => {
    host.push!(approval("a3", { toolName: "browser_navigate", callId: "browser-call", arguments: "{}", reason: "open example.com" }));
    expect(cards).toHaveLength(1);
    expect(cards[0]).toMatchObject({ kind: "browserPermission", browserPermission: ask });
    expect(cards[0]).not.toHaveProperty("reason");
    await chat.respondApproval("a3", "accept", { browserGrant: "always" } as never);
    expect(host.grants).toEqual([["browser-call", "always"]]);
    expect(host.calls).toEqual([{ method: "approval.respond", params: { id: "a3", outcome: "allowed-once" } }]);
  });

  test("a computer-use card records the grant before answering, session scope", async () => {
    host.push!(approval("a6", { toolName: "computer_click", callId: "cu-call", arguments: JSON.stringify({ bundle_id: "com.apple.TextEdit" }) }));
    await vi.waitFor(() => { expect(cards).toHaveLength(1); });
    await chat.respondApproval("a6", "accept", { computerUseGrant: "session" } as never);
    expect(host.calls).toEqual([
      { method: "ftaiComputerUse.chooseGrant", params: { callId: "cu-call", bundleId: "com.apple.TextEdit", scope: "session" } },
      { method: "approval.respond", params: { id: "a6", outcome: "allowed-once" } },
    ]);
  });

  test("a computer-use card records the grant before answering, always scope", async () => {
    host.push!(approval("a7", { toolName: "computer_type_text", callId: "cu-call", arguments: JSON.stringify({ bundle_id: "com.apple.TextEdit" }) }));
    await vi.waitFor(() => { expect(cards).toHaveLength(1); });
    await chat.respondApproval("a7", "accept", { computerUseGrant: "always" } as never);
    expect(host.calls).toEqual([
      { method: "ftaiComputerUse.chooseGrant", params: { callId: "cu-call", bundleId: "com.apple.TextEdit", scope: "always" } },
      { method: "approval.respond", params: { id: "a7", outcome: "allowed-once" } },
    ]);
  });

  test("a failed computer-use grant hand-off does not swallow the answer", async () => {
    host.push!(approval("a9", { toolName: "computer_click", callId: "cu-call", arguments: JSON.stringify({ bundle_id: "com.apple.TextEdit" }) }));
    await vi.waitFor(() => { expect(cards).toHaveLength(1); });
    // 记账只是「下次是否再问」，交不到时用户的选择仍要送达宿主，这一次照常放行。
    host.answers.set("ftaiComputerUse.chooseGrant", () => { throw new Error("host is offline"); });
    await chat.respondApproval("a9", "accept", { computerUseGrant: "always" } as never);
    expect(host.calls).toEqual([
      { method: "ftaiComputerUse.chooseGrant", params: { callId: "cu-call", bundleId: "com.apple.TextEdit", scope: "always" } },
      { method: "approval.respond", params: { id: "a9", outcome: "allowed-once" } },
    ]);
  });

  test("declining a computer-use card sends no grant", async () => {
    host.push!(approval("a8", { toolName: "computer_click", callId: "cu-call", arguments: JSON.stringify({ bundle_id: "com.apple.TextEdit" }) }));
    await vi.waitFor(() => { expect(cards).toHaveLength(1); });
    await chat.respondApproval("a8", "decline", { computerUseGrant: "always" } as never);
    expect(host.calls).toEqual([{ method: "approval.respond", params: { id: "a8", outcome: "rejected" } }]);
  });

  test("declining sends no grants", async () => {
    host.push!(approval("a4", { toolName: "mcp__docs__search", arguments: "{}" }));
    await vi.waitFor(() => { expect(cards).toHaveLength(1); });
    await chat.respondApproval("a4", "decline", { mcpApproval: "always" });
    expect(host.remembered).toEqual([]);
    expect(host.calls).toEqual([{ method: "approval.respond", params: { id: "a4", outcome: "rejected" } }]);
  });

  test("a request withdrawn while its card is being prepared never shows", async () => {
    let propose: (prefix: string[]) => void = () => {};
    host.answers.set("ftaiCommandRules.allowPrefixProposal", () => new Promise((resolve) => { propose = resolve; }));
    const resolved: string[] = [];
    const stop = chat.onInteractionResolved((id) => resolved.push(id));
    host.push!(approval("a5", { toolName: "bash", arguments: JSON.stringify({ command: "ls" }) }));
    await vi.waitFor(() => { expect(host.calls).toHaveLength(1); });
    host.push!({ type: "resolved", id: "a5" });
    propose(["ls"]);
    await new Promise((resolve) => setTimeout(resolve, 0));
    stop();
    expect(resolved).toEqual(["a5"]);
    expect(cards).toEqual([]);
  });
});
