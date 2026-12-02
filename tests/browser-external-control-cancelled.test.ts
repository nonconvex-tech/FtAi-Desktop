import { describe, expect, it } from "vitest";
import { parseDebuggerNotification } from "@shared/browser/external/protocol";

const CHROME_TAB = "external:instance-a:42";

describe("协议：debugger.detached 带 conversationId", () => {
  it("FtAi 解析扩展的通知时保留 conversationId", () => {
    const parsed = parseDebuggerNotification("debugger.detached", { tabId: CHROME_TAB, reason: "canceled_by_user", conversationId: "s1" }, "instance-a");
    expect(parsed).toMatchObject({ kind: "detached", tabId: CHROME_TAB, reason: "canceled_by_user", conversationId: "s1" });
  });
});
