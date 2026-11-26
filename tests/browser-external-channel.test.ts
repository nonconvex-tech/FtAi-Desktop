import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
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

  it("主进程开发、正式构建都注入同一个档位常量", () => {
    const dev = readFileSync("scripts/dev/dev-electron.mjs", "utf8");
    const production = readFileSync("scripts/build/build-electron.mjs", "utf8");
    expect(dev).toContain("__FTAI_BROWSER_CHANNEL__");
    expect(production).toContain("__FTAI_BROWSER_CHANNEL__");
    expect(dev).toContain('process.env.FTAI_BROWSER_CHANNEL === "production" ? "production" : "dev"');
    expect(production).toContain('process.env.FTAI_BROWSER_CHANNEL === "dev" ? "dev" : "production"');
  });
});
