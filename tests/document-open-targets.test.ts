import { afterAll, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

vi.mock("electron", () => ({
  ipcMain: { handle: () => {} },
  shell: { openPath: async () => "" },
  app: { getFileIcon: undefined },
}));
import {
  DOC_APP_SPECS_FOR_TEST,
  documentAppSpecsForFile,
  listDocumentOpenTargets,
} from "../apps/electron/main/ipc/launcher.ipc";

const dir = mkdtempSync(join(tmpdir(), "ftai-openwith-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

function realFile(name: string): string {
  const target = join(dir, name);
  writeFileSync(target, "x");
  return target;
}

const idsFor = (name: string) => documentAppSpecsForFile(`/tmp/${name}`).map((s) => s.id);

describe("文档打开方式候选", () => {
  it("pptx 不推荐只能看 PDF 的预览", () => {
    expect(idsFor("deck.pptx")).not.toContain("com.apple.Preview");
  });

  it("pptx 推荐演示文稿类程序", () => {
    const ids = idsFor("deck.pptx");
    expect(ids).toContain("com.apple.Keynote");
    expect(ids).toContain("com.microsoft.Powerpoint");
    expect(ids).toContain("org.libreoffice.script");
  });

  it("各格式互不串台：表格不出现在演示文稿里，反之亦然", () => {
    expect(idsFor("deck.pptx")).not.toContain("com.microsoft.Excel");
    expect(idsFor("book.xlsx")).not.toContain("com.microsoft.Powerpoint");
    expect(idsFor("book.xlsx")).toContain("com.apple.Numbers");
  });

  it("pdf 仍然保留预览", () => {
    expect(idsFor("paper.pdf")).toContain("com.apple.Preview");
  });

  it("大小写扩展名一视同仁", () => {
    expect(idsFor("DECK.PPTX")).toContain("com.apple.Keynote");
  });

  /** 漏声明等于对所有文档都列出来，这条守住的是"新增候选必须声明格式"。 */
  it("每个候选都声明了可处理的格式", () => {
    for (const spec of DOC_APP_SPECS_FOR_TEST) {
      expect(spec.documentExtensions, `${spec.id} 缺少 documentExtensions`).toBeTruthy();
      expect(spec.documentExtensions!.length).toBeGreaterThan(0);
    }
  });
});

describe("打开方式列表", () => {
  /**
   * 「默认应用」这一项不说明会打开什么，实测也未必对：本机 pptx 的系统默认
   * 处理器是 ChatGPT.app。列表只放点名道姓的程序。
   */
  it("不含泛指的默认应用项", async () => {
    const targets = await listDocumentOpenTargets(realFile("deck.pptx"));
    expect(targets.some((t) => t.id === "default")).toBe(false);
    expect(targets.some((t) => t.isDefault)).toBe(false);
  });

  it("列出的每一项都有具体名字", async () => {
    const targets = await listDocumentOpenTargets(realFile("slides.pptx"));
    for (const target of targets) {
      expect(target.label.trim().length).toBeGreaterThan(0);
      expect(target.label).not.toBe("Default Application");
    }
  });
});
