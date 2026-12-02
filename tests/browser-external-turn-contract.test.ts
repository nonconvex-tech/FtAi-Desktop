import { describe, expect, it } from "vitest";
import * as protocol from "@shared/browser/external/protocol";

describe("turn.end 的 title", () => {
  it("FtAi 解析 turn.end 参数时保留 title", () => {
    expect((protocol.parseTurnEndParams as (value: unknown) => unknown)({ conversationId: "s1", title: "标题" }))
      .toEqual({ conversationId: "s1", title: "标题" });
  });
});
