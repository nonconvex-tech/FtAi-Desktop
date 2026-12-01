import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  ARTIFACT_PROTOCOL_SCHEME,
  buildArtifactContentSecurityPolicy,
  createArtifactProtocolHandler,
  isValidArtifactId,
  normalizeArtifactProjectPath,
  resolveArtifactRoute,
} from "../apps/electron/main/artifact-sandbox";

const VALID_ID = "550e8400-e29b-41d4-a716-446655440000";
const VALID_SHA = "a".repeat(64);
const tempDirs: string[] = [];

function createTempRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), "ftai-artifact-sandbox-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("Artifact Sandbox", () => {
  it("严格按 UUID v4 校验产物实例 Origin", () => {
    expect(isValidArtifactId(VALID_ID)).toBe(true);
    expect(isValidArtifactId("550e8400-e29b-11d4-a716-446655440000")).toBe(false);
    expect(isValidArtifactId("shared-host")).toBe(false);
    expect(isValidArtifactId("..")).toBe(false);
  });

  it("生成零外网严格 CSP", () => {
    const csp = buildArtifactContentSecurityPolicy();
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain("script-src 'self' 'unsafe-inline'");
    expect(csp).toContain("style-src 'self' 'unsafe-inline'");
    expect(csp).toContain("connect-src 'self'");
    expect(csp).toContain("object-src 'none'");
    expect(csp).toContain("base-uri 'none'");
    expect(csp).toContain("form-action 'none'");
    expect(csp).toContain("frame-ancestors ftai-app://app 'self'");
  });

  it("规范化并阻止 /project/ 路径穿越、反斜杠与 Windows 保留名", () => {
    expect(normalizeArtifactProjectPath("deck.json")).toBe("deck.json");
    expect(normalizeArtifactProjectPath("slides/cover.html")).toBe("slides/cover.html");
    expect(normalizeArtifactProjectPath("../meta.json")).toBeNull();
    expect(normalizeArtifactProjectPath("slides/%2e%2e/deck.json")).toBeNull();
    expect(normalizeArtifactProjectPath("slides\\cover.html")).toBeNull();
    expect(normalizeArtifactProjectPath("/deck.json")).toBeNull();
    expect(normalizeArtifactProjectPath("slides//cover.html")).toBeNull();
    expect(normalizeArtifactProjectPath("CON.html")).toBeNull();
  });

  it("路由白名单仅放行 _stage / _vendor / _fonts / _blob / project", () => {
    expect(resolveArtifactRoute("/_stage/stage.html")).toMatchObject({ kind: "stage" });
    expect(resolveArtifactRoute("/_stage/stage.js")).toMatchObject({ kind: "stage" });
    expect(resolveArtifactRoute("/_stage/print.html")).toMatchObject({ kind: "stage" });
    expect(resolveArtifactRoute("/_stage/doc-view.html")).toMatchObject({ kind: "stage" });
    expect(resolveArtifactRoute("/_stage/doc-view.js")).toMatchObject({ kind: "stage" });
    expect(resolveArtifactRoute("/_stage/doc-print.html")).toMatchObject({ kind: "stage" });
    expect(resolveArtifactRoute("/_stage/doc-themes.css")).toMatchObject({ kind: "stage" });
    expect(resolveArtifactRoute("/_stage/markdown-it.umd.min.js")).toMatchObject({ kind: "stage" });
    expect(resolveArtifactRoute("/_stage/unknown.html")).toBeNull();

    expect(resolveArtifactRoute("/_vendor/echarts.min.js")).toMatchObject({ kind: "vendor" });
    expect(resolveArtifactRoute("/_vendor/mermaid.min.js")).toMatchObject({ kind: "vendor" });
    expect(resolveArtifactRoute("/_vendor/../secret.js")).toBeNull();

    expect(resolveArtifactRoute(`/_blob/${VALID_SHA}.png`)).toMatchObject({
      kind: "blob",
      contentType: "image/png",
    });
    expect(resolveArtifactRoute("/_blob/not-a-sha.png")).toBeNull();
    expect(resolveArtifactRoute(`/_blob/${VALID_SHA}.exe`)).toBeNull();

    expect(resolveArtifactRoute("/project/deck.json")).toMatchObject({
      kind: "project",
      relativePath: "deck.json",
      contentType: "application/json; charset=utf-8",
    });
    expect(resolveArtifactRoute("/project/sections/summary.md")).toMatchObject({
      kind: "project",
      relativePath: "sections/summary.md",
      contentType: "text/markdown; charset=utf-8",
    });
    expect(resolveArtifactRoute("/meta.json")).toBeNull();
  });

  it("协议处理器只读返回实例内 project 与 blob，并拦截非 GET、非法 host 与符号链接逃逸", async () => {
    const root = createTempRoot();
    const projectDir = join(root, VALID_ID, "project", "slides");
    const blobsDir = join(root, VALID_ID, "blobs");
    mkdirSync(projectDir, { recursive: true });
    mkdirSync(blobsDir, { recursive: true });

    writeFileSync(join(root, VALID_ID, "project", "deck.json"), '{"title":"Q4"}');
    writeFileSync(join(projectDir, "cover.html"), "<section id=\"cover\"><h1>Hello</h1></section>");
    writeFileSync(join(blobsDir, `${VALID_SHA}.png`), Buffer.from([0x89, 0x50, 0x4e, 0x47]));

    const outsideSecret = join(root, "secret.txt");
    writeFileSync(outsideSecret, "TOP_SECRET");
    symlinkSync(outsideSecret, join(root, VALID_ID, "project", "leak.txt"));

    const handler = createArtifactProtocolHandler({ getArtifactsRoot: () => root });

    const deckRes = await handler(new Request(`${ARTIFACT_PROTOCOL_SCHEME}://${VALID_ID}/project/deck.json`));
    expect(deckRes.status).toBe(200);
    expect(deckRes.headers.get("content-type")).toBe("application/json; charset=utf-8");
    expect(deckRes.headers.get("x-content-type-options")).toBe("nosniff");
    expect(await deckRes.text()).toBe('{"title":"Q4"}');

    const blobRes = await handler(new Request(`${ARTIFACT_PROTOCOL_SCHEME}://${VALID_ID}/_blob/${VALID_SHA}.png`));
    expect(blobRes.status).toBe(200);
    expect(blobRes.headers.get("content-type")).toBe("image/png");

    // 符号链接逃逸必须返回 404
    const leakRes = await handler(new Request(`${ARTIFACT_PROTOCOL_SCHEME}://${VALID_ID}/project/leak.txt`));
    expect(leakRes.status).toBe(404);

    // 写请求与非法实例 ID 必须返回 404
    const postRes = await handler(new Request(`${ARTIFACT_PROTOCOL_SCHEME}://${VALID_ID}/project/deck.json`, { method: "POST" }));
    expect(postRes.status).toBe(404);

    const invalidHostRes = await handler(new Request(`${ARTIFACT_PROTOCOL_SCHEME}://not-uuid/project/deck.json`));
    expect(invalidHostRes.status).toBe(404);

    // 实例元数据 meta.json 不在路由白名单内
    writeFileSync(join(root, VALID_ID, "meta.json"), '{"id":"secret"}');
    const metaRes = await handler(new Request(`${ARTIFACT_PROTOCOL_SCHEME}://${VALID_ID}/meta.json`));
    expect(metaRes.status).toBe(404);
  });
});
