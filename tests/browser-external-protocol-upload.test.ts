import { describe, expect, it } from "vitest";
import * as protocol from "@shared/browser/external/protocol";

describe("调试命令白名单", () => {
  it("其余危险类别仍不在白名单里（网络、存储、下载、关浏览器、开新目标）", () => {
    const list = protocol.EXTERNAL_BROWSER_DEBUGGER_COMMANDS as readonly string[];
    for (const method of ["Network.getCookies", "Storage.getCookies", "Page.setDownloadBehavior", "Browser.close", "Target.createTarget"]) {
      expect(list).not.toContain(method);
    }
  });
});
