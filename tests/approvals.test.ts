import { describe, expect, it } from "vitest";
import type { SessionEvent } from "@/services/rust/session-events";
import { APPROVAL_OUTCOMES, approvalDetail, approvalKind, settledCallIds } from "@/services/rust/approvals";

describe("宿主的审批请求换成界面的审批卡片", () => {
  it("卡片样式按工具定：命令、写文件，其余按使用工具", () => {
    expect(["bash", "pwsh", "write", "edit", "documents_batch", "documents_read", "web_fetch"].map(approvalKind))
      .toEqual(["commandExecution", "commandExecution", "fileChange", "fileChange", "fileChange", "toolCall", "toolCall"]);
  });

  it("卡片上显示命令原文、要写的文件路径，或其他工具的整份参数", () => {
    expect(approvalDetail("bash", JSON.stringify({ command: "curl https://example.com", timeout: 10 })))
      .toBe("curl https://example.com");
    expect(approvalDetail("write", JSON.stringify({ file_path: "/etc/hosts", content: "x" }))).toBe("/etc/hosts");
    // documents 工具按各自写的路径参数
    expect(approvalDetail("documents_batch", JSON.stringify({ path: "/tmp/a.docx", commands: [] }))).toBe("/tmp/a.docx");
    expect(approvalDetail("documents_convert", JSON.stringify({ source_path: "a.md", destination_path: "/tmp/a.docx" }))).toBe("/tmp/a.docx");
    expect(approvalDetail("web_fetch", '{"url":"https://example.com"}')).toBe('{\n  "url": "https://example.com"\n}');
  });

  it("参数不是 JSON 或缺字段时显示原文，找不到调用时不显示", () => {
    expect(approvalDetail("bash", "not json")).toBe("not json");
    expect(approvalDetail("write", '{"content":"x"}')).toBe('{"content":"x"}');
    expect(approvalDetail("web_fetch", undefined)).toBeUndefined();
  });

  it("用户的决定换成宿主的结果：只有允许这一次", () => {
    expect(APPROVAL_OUTCOMES).toEqual({ accept: "allowed-once", decline: "rejected", cancel: "cancelled" });
  });

  it("别处先答时据以撤卡的调用：审批记下结论（对上它的申请取到调用）或调用有了结果", () => {
    const event = (seq: number, type: string, data: unknown) => ({ type, seq, time: seq, data }) as unknown as SessionEvent;
    const asked = event(1, "approval/asked", { id: "a1", toolName: "bash", callId: "c1" });
    const askedWithoutCall = event(2, "approval/asked", { id: "a2", toolName: "bash" });
    const decided = event(3, "approval/decided", { id: "a1", outcome: "allowed-once" });
    const decidedWithoutCall = event(4, "approval/decided", { id: "a2", outcome: "rejected" });
    const result = event(5, "tool/result", { turn: 1, message: { toolCallId: "q1", content: [] } });
    const window = [asked, askedWithoutCall, decided, decidedWithoutCall, result];
    expect([...settledCallIds([decided, decidedWithoutCall, result], window)]).toEqual(["c1", "q1"]);
    expect(settledCallIds([asked], window).size).toBe(0);
  });
});
