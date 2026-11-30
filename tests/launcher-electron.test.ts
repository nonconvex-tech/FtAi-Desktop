import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { ipcMain, shell } from "electron";
import { launcherIpc } from "@shared/ipc/launcher";
import { invokeHandler } from "./helpers/ipc-main";
import {
  registerLauncherIpc,
  validateWorkspaceDirectory,
  validateExistingFile,
  validateDocumentFile,
  validateWebResource,
  resolveBrowserPreviewUrl,
  resolveWebOpenTargetList,
  listWorkspaceOpenTargets,
  listFileOpenTargets,
  listDocumentOpenTargets,
  listWebOpenTargets,
  openWorkspaceTarget,
  openFileWithTarget,
  openDocumentWithTarget,
  openWebWithTarget,
} from "../apps/electron/main/ipc/launcher.ipc";

vi.mock("electron", () => ({
  app: {
    getFileIcon: vi.fn().mockResolvedValue({
      isEmpty: () => false,
      toDataURL: () => "data:image/png;base64,mockImageDataUrl",
    }),
  },
  shell: {
    openPath: vi.fn().mockResolvedValue(""),
    openExternal: vi.fn().mockResolvedValue(undefined),
    showItemInFolder: vi.fn(),
  },
  ipcMain: {
    handle: vi.fn(),
  },
}));

describe("Launcher Electron Main IPC (STUB-08 ~ STUB-13)", () => {
  let testDir: string;

  beforeEach(() => {
    testDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ftai-launcher-test-")));
    vi.clearAllMocks();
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

  describe("STUB-08: Workspace Open Targets", () => {
    it("lists available workspace targets with default fileManager and icons", async () => {
      const targets = await listWorkspaceOpenTargets();
      expect(targets.length).toBeGreaterThanOrEqual(1);

      const defaultTarget = targets.find((t) => t.isDefault);
      expect(defaultTarget).toBeDefined();
      expect(["finder", "explorer", "fileManager"]).toContain(defaultTarget?.id);
      expect(defaultTarget?.kind).toBe("fileManager");
      // 验证原生图标字段已解析或存在
      if (defaultTarget?.icon) {
        expect(defaultTarget.icon).toMatch(/^data:image\/png;base64,/);
      }
    });

    it("opens workspace using fileManager (Finder/Explorer)", async () => {
      await openWorkspaceTarget(testDir, "finder");
      expect(shell.openPath).toHaveBeenCalledWith(testDir);
    });
  });

  describe("STUB-09: File Open Targets", () => {
    it("lists file open targets with default application and icons", async () => {
      const testFile = createTestFile("code.ts");
      const targets = await listFileOpenTargets(testFile);

      expect(targets.length).toBeGreaterThanOrEqual(2);
      expect(targets[0].id).toBe("default");
      expect(targets[0].isDefault).toBe(true);
      expect(targets[1].id).toMatch(/finder|explorer/);
      if (targets[0].icon) {
        expect(targets[0].icon).toMatch(/^data:image\/png;base64,/);
      }
    });

    it("opens file with default target and finder target", async () => {
      const testFile = createTestFile("main.rs");

      await openFileWithTarget(testFile, "default");
      expect(shell.openPath).toHaveBeenCalledWith(testFile);

      await openFileWithTarget(testFile, "finder");
      expect(shell.showItemInFolder).toHaveBeenCalledWith(testFile);
    });

    it("媒体文件不把代码编辑器混入打开目标列表", async () => {
      const videoFile = createTestFile("clip.mp4");
      const targets = await listFileOpenTargets(videoFile);

      expect(targets[0].id).toBe("default");
      expect(targets[1].id).toMatch(/finder|explorer|fileManager/);
      expect(targets.some((t) => ["vscode", "cursor", "windsurf", "zed", "webstorm"].includes(t.id))).toBe(false);
    });
  });

  describe("STUB-10 & STUB-11: Document Open", () => {
    /**
     * 曾经列表首项固定是泛指的「默认应用」，现已移除：那一项不说明会打开什么，
     * 实测也未必对（本机 pptx 的系统默认处理器是 ChatGPT.app）。
     * 现在每一项都对应一个点名道姓、且确实装了的程序。
     */
    it("lists only concrete installed applications", async () => {
      const pdf = createTestFile("whitepaper.pdf");
      const targets = await listDocumentOpenTargets(pdf);

      expect(targets.every((target) => target.id !== "default")).toBe(true);
      expect(targets.every((target) => !target.isDefault)).toBe(true);
      for (const target of targets) {
        expect(target.label.trim().length).toBeGreaterThan(0);
      }
    });

    it("opens document using default system handler", async () => {
      const pdf = createTestFile("document.pdf");
      await openDocumentWithTarget(pdf, "default");
      expect(shell.openPath).toHaveBeenCalledWith(pdf);
    });
  });

  describe("STUB-12 & STUB-13: Web Resource Open", () => {
    it("lists web open targets with default browser", async () => {
      const targets = await listWebOpenTargets({ kind: "url", value: "https://ftai.chat" });
      expect(targets.length).toBeGreaterThanOrEqual(1);

      const defaultBrowser = targets.find((t) => t.id === "default");
      expect(defaultBrowser).toBeDefined();
      expect(defaultBrowser?.isDefault).toBe(true);
    });

    it("opens web url using default browser via shell.openExternal", async () => {
      const url = "https://ftai.chat/docs";
      await openWebWithTarget({ kind: "url", value: url }, "default");
      expect(shell.openExternal).toHaveBeenCalledWith(url);
    });

    it("opens local html using default browser via shell.openPath", async () => {
      const htmlFile = createTestFile("index.html");
      await openWebWithTarget({ kind: "path", value: htmlFile }, "default");
      expect(shell.openPath).toHaveBeenCalledWith(htmlFile);
    });
  });

  describe("IPC 路由", () => {
    it("预期失败按稳定错误码回给渲染进程，系统给出的失败描述留在 message", async () => {
      registerLauncherIpc();
      const handlers = new Map(vi.mocked(ipcMain.handle).mock.calls.map(([channel, handler]) => [channel, handler]));

      expect(await invokeHandler(handlers, launcherIpc.workspaceOpen, { path: "relative/path", targetId: "finder" }))
        .toMatchObject({ ok: false, error: { code: "invalid_path" } });
      expect(await invokeHandler(handlers, launcherIpc.webOpenTargets, { kind: "url", value: "ftp://example.com" }))
        .toMatchObject({ ok: false, error: { code: "unsupported_protocol" } });

      const doc = createTestFile("report.pdf");
      vi.mocked(shell.openPath).mockResolvedValueOnce("No application knows how to open this file");
      expect(await invokeHandler(handlers, launcherIpc.documentOpenWith, { path: doc, targetId: "default" }))
        .toMatchObject({ ok: false, error: { code: "open_failed", message: "No application knows how to open this file" } });
    });
  });
});
