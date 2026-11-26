import { describe, expect, test, vi } from "vitest";
import type { ChatInteractionRequest } from "@/services/chat.service";

/**
 * Rust 宿主版对话服务的审批卡理由：申请方带了多语言说明（提权的申请带中英两份）时按界面语言取，否则用原文，同 0.12 版。
 * 宿主连接换成桩，直接推送 `interactions.watch` 的审批项。
 */

const host = vi.hoisted(() => ({ push: undefined as ((item: unknown) => void) | undefined }));

vi.mock("@/services/rust/rust-client", async (original) => ({
  ...(await original<object>()),
  rustWatch: (_method: string, _params: unknown, onItem: (item: unknown) => void) => {
    host.push = onItem;
    return () => {};
  },
}));

const { applyLocale } = await import("@/i18n");
const { chatServiceRust: chat } = await import("@/services/rust/chat.service.rust");

describe("approval reasons from the Rust host", () => {
  test("use the display reason of the current language and fall back to the raw reason", () => {
    const seen: ChatInteractionRequest[] = [];
    const stop = chat.onInteractionRequest((request) => seen.push(request));
    const approval = (extra: Record<string, unknown>) => ({ type: "approval", id: `a${seen.length}`, sessionId: "s1", toolName: "edit", ...extra });
    const escalation = { reason: "escalate sandbox to workspace-write: why", displayReason: { en: "Allow this operation with workspace-write permissions: why", zh: "允许本次操作使用 workspace-write 权限：why" } };
    applyLocale("zh-CN");
    host.push!(approval(escalation));
    applyLocale("en-US");
    host.push!(approval(escalation));
    host.push!(approval({ reason: "open example.com" }));
    host.push!(approval({}));
    stop();
    expect(seen.map((request) => (request as { reason?: string }).reason)).toEqual([
      "允许本次操作使用 workspace-write 权限：why",
      "Allow this operation with workspace-write permissions: why",
      "open example.com",
      undefined,
    ]);
  });
});
