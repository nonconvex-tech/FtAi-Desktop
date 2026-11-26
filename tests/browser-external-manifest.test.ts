import { describe, expect, it } from "vitest";
import { readFile } from "node:fs/promises";

describe("扩展最低 Chrome 版本", () => {
  it("声明 Chrome 120 作为最低版本", async () => {
    const manifest = JSON.parse(await readFile(new URL("../apps/browser-extension/manifest.json", import.meta.url), "utf8"));
    expect(manifest.minimum_chrome_version).toBe("120");
  });
});
