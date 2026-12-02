// @vitest-environment jsdom
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { splitLicenseDocumentChunks } from "@/components/react/settings/GeneralSettings";
import { isWebDocumentPath, serveWebDocument } from "../apps/electron/main/host/web-app";

vi.mock("@/lib/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

describe("许可文本按需加载与分段", () => {
  const rootDir = resolve(import.meta.dirname, "..");

  it("Electron 主进程静态文档路由支持提供 /assets/licenses/*.txt", async () => {
    const dist = mkdtempSync(join(tmpdir(), "ftai-licenses-"));
    mkdirSync(join(dist, "assets", "licenses"), { recursive: true });
    writeFileSync(join(dist, "assets", "licenses", "third-party-notices.txt"), "NOTICE BODY");

    expect(isWebDocumentPath("/assets/licenses/third-party-notices.txt")).toBe(true);
    const response = await serveWebDocument(
      new Request("ftai-app://app/assets/licenses/third-party-notices.txt"),
      dist,
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    expect(await response.text()).toBe("NOTICE BODY");
  });

  it("splitLicenseDocumentChunks 能将真实 3.6 MB 许可文档切分为多个有界分片", () => {
    const mpl = readFileSync(
      join(rootDir, "packages/client/app/src/client/assets/licenses/mpl-2.0.txt"),
      "utf8",
    );
    const notices = readFileSync(
      join(rootDir, "packages/client/app/src/client/assets/licenses/third-party-notices.txt"),
      "utf8",
    );
    const chunks = splitLicenseDocumentChunks("UPSTREAM HEADER", mpl, notices);
    expect(chunks.length).toBeGreaterThan(50);
    expect(chunks[0]).toBe("UPSTREAM HEADER");
    expect(chunks.join("\n")).toContain("Mozilla Public License Version 2.0");
    expect(chunks.join("\n")).toContain(
      "THE FOLLOWING SETS FORTH ATTRIBUTION NOTICES FOR THIRD PARTY SOFTWARE",
    );
    // 单个分片体积受控，避免一次性向单个 DOM 节点塞入数兆字节
    expect(Math.max(...chunks.map((c) => c.length))).toBeLessThanOrEqual(25_000);
  });
});
