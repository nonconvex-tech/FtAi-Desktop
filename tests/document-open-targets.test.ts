import { describe, expect, it, vi } from "vitest";

vi.mock("electron", () => ({
  ipcMain: { handle: () => {} },
  shell: { openPath: async () => "" },
  app: { getFileIcon: undefined },
}));
import {
  DOC_APP_SPECS_FOR_TEST,
  documentAppSpecsForFile,
} from "../apps/electron/main/ipc/launcher.ipc";

const idsFor = (name: string) => documentAppSpecsForFile(`/tmp/${name}`).map((s) => s.id);

describe("文档打开方式候选", () => {
  it("pptx 不推荐只能看 PDF 的预览", () => {
    expect(idsFor("deck.pptx")).not.toContain("com.apple.Preview");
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
