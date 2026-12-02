import { describe, expect, it } from "vitest";
import { resolveBrowserChannel } from "../apps/electron/main/browser/external/channel";

describe("浏览器档位常量", () => {
  it("开发和正式构建有稳定默认值", () => {
    expect(resolveBrowserChannel({ buildMode: "dev" })).toBe("dev");
    expect(resolveBrowserChannel({ buildMode: "production" })).toBe("production");
  });

  it("FTAI_BROWSER_CHANNEL 只接受 dev / production，并覆盖默认值", () => {
    expect(resolveBrowserChannel({ buildMode: "dev", env: "production" })).toBe("production");
    expect(resolveBrowserChannel({ buildMode: "production", env: "dev" })).toBe("dev");
    expect(resolveBrowserChannel({ buildMode: "dev", env: "staging" })).toBe("dev");
  });

});
