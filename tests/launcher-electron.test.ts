import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import {
  validateWorkspaceDirectory,
  validateExistingFile,
  validateDocumentFile,
  validateWebResource,
  resolveBrowserPreviewUrl,
  resolveWebOpenTargetList,
} from "../apps/electron/main/ipc/launcher.ipc";

// launcher.ipc 顶层引用 electron；这里只测路径与目标列表的纯判定，不经主进程模块。
vi.mock("electron", () => ({ app: {}, shell: {}, ipcMain: { handle: () => {} } }));

describe("Launcher 路径与目标校验", () => {
  let testDir: string;

  beforeEach(() => {
    testDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ftai-launcher-test-")));
  });

  afterEach(() => {
    try {
      fs.rmSync(testDir, { recursive: true, force: true });
    } catch {
      // 忽略清理异常
    }
  });

  function createTestFile(filename: string, content: string = "hello"): string {
    const fullPath = path.join(testDir, filename);
    fs.writeFileSync(fullPath, content, "utf8");
    return fullPath;
  }

  describe("Validation Logic", () => {
    it("validates workspace directory correctly", () => {
      expect(() => validateWorkspaceDirectory(testDir)).not.toThrow();

      const testFile = createTestFile("file.txt");
      expect(() => validateWorkspaceDirectory(testFile)).toThrowError(/not_directory/);

      expect(() => validateWorkspaceDirectory(path.join(testDir, "non_existent"))).toThrowError(
        /path_not_found/,
      );

      expect(() => validateWorkspaceDirectory("relative/path")).toThrowError(/invalid_path/);
    });

    it("validates existing regular file correctly", () => {
      const testFile = createTestFile("doc.txt");
      expect(() => validateExistingFile(testFile)).not.toThrow();

      expect(() => validateExistingFile(testDir)).toThrowError(/unsupported_path_type/);

      expect(() => validateExistingFile(path.join(testDir, "non_existent.txt"))).toThrowError(
        /path_not_found/,
      );

      expect(() => validateExistingFile("relative.txt")).toThrowError(/invalid_path/);
    });

    it("validates document file extensions (Word/Excel/PPT/PDF/HTML)", () => {
      const pdf = createTestFile("report.pdf");
      const docx = createTestFile("report.docx");
      const html = createTestFile("index.html");
      const png = createTestFile("image.png");

      expect(() => validateDocumentFile(pdf)).not.toThrow();
      expect(() => validateDocumentFile(docx)).not.toThrow();
      expect(() => validateDocumentFile(html)).not.toThrow();

      expect(() => validateDocumentFile(png)).toThrowError(/unsupported_path_type/);
    });

    it("validates WebResource (URL and HTML path)", () => {
      expect(() => validateWebResource({ kind: "url", value: "https://example.com" })).not.toThrow();
      expect(() => validateWebResource({ kind: "url", value: "http://localhost:3000" })).not.toThrow();

      expect(() => validateWebResource({ kind: "url", value: "ftp://example.com" })).toThrowError(
        /unsupported_protocol/,
      );

      expect(() => validateWebResource({ kind: "url", value: "not-a-url" })).toThrowError(
        /invalid_url/,
      );

      const html = createTestFile("page.html");
      expect(() => validateWebResource({ kind: "path", value: html })).not.toThrow();

      const txt = createTestFile("note.txt");
      expect(() => validateWebResource({ kind: "path", value: txt })).toThrowError(
        /unsupported_path_type/,
      );
    });

    it("把本地产物解析成 file URL，非 HTML 与不存在的路径拿不到 URL", () => {
      const html = createTestFile("site.html");
      const url = resolveBrowserPreviewUrl({ kind: "path", value: html });
      expect(url.startsWith("file://")).toBe(true);
      expect(decodeURIComponent(new URL(url).pathname)).toBe(html);

      // 校验口径与「打开方式」一致：这三类都不该进到浏览器标签里
      expect(() => resolveBrowserPreviewUrl({ kind: "path", value: createTestFile("note.txt") }))
        .toThrowError(/unsupported_path_type/);
      expect(() => resolveBrowserPreviewUrl({ kind: "path", value: path.join(testDir, "missing.html") }))
        .toThrowError(/path_not_found/);
      expect(() => resolveBrowserPreviewUrl({ kind: "path", value: "relative/page.html" }))
        .toThrowError(/invalid_path/);
      // 网址走另一条路径（直接开标签），这里只负责本地文件
      expect(() => resolveBrowserPreviewUrl({ kind: "url", value: "https://example.com" }))
        .toThrowError(/unsupported_path_type/);
    });
  });

  describe("浏览器候选列表与默认项去重", () => {
    const browsers = [
      { id: "com.apple.Safari", label: "Safari", appPath: "/Applications/Safari.app" },
      { id: "com.google.Chrome", label: "Google Chrome", appPath: "/Applications/Google Chrome.app" },
    ];

    it("默认浏览器已点名出现时不再重复列出泛指项", () => {
      const listed = resolveWebOpenTargetList(browsers, {
        path: "/Applications/Google Chrome.app",
      });
      // 同一个程序不该既叫「默认浏览器」又叫「Google Chrome」摆两遍
      expect(listed.map((target) => target.id)).toEqual(["com.apple.Safari", "com.google.Chrome"]);
      expect(listed.find((target) => target.id === "com.google.Chrome")?.isDefault).toBe(true);
    });

    it("路径只差尾部分隔符时仍判定为同一个应用", () => {
      const listed = resolveWebOpenTargetList(browsers, {
        path: "/Applications/Google Chrome.app/",
      });
      expect(listed.some((target) => target.id === "default")).toBe(false);
    });

    it("默认浏览器不在候选表或查不到时保留兜底入口", () => {
      // 冷门浏览器：候选表里没有它，用户仍需要一个能用系统默认打开的入口
      const unlisted = resolveWebOpenTargetList(browsers, {
        path: "/Applications/Arc.app",
        icon: "data:image/png;base64,arc",
      });
      expect(unlisted[0]).toMatchObject({
        id: "default",
        isDefault: true,
        icon: "data:image/png;base64,arc",
      });
      // Linux 不支持该查询，同样要留兜底
      expect(resolveWebOpenTargetList(browsers, null)[0].id).toBe("default");
    });
  });
});
