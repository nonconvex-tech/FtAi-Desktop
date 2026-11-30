import { test, expect, vi } from "vitest";
import type { TurnChangeSummary } from "@/types";
import {
  GENERATED_ARTIFACT_EXTENSIONS,
  generatedArtifactCandidates,
  generatedArtifactKind,
  generatedWebsiteTitle,
  isDocumentArtifactKind,
} from "@/lib/generated-artifacts.ts";

// launcher.ipc 顶层引用 electron，这里只需要它导出的扩展名常量
vi.mock("electron", () => ({
  ipcMain: { handle: () => {} },
  shell: {},
  app: {},
}));
import { DOCUMENT_EXTENSIONS } from "../apps/electron/main/ipc/launcher.ipc";

const resolve = (cwd: string, path: string) => `${cwd}/${path}`;

function summary(files: TurnChangeSummary["files"]): TurnChangeSummary {
  return { sessionId: "s", seq: 1, recordedAt: 0, turnId: "s:1", cwd: "/tmp/project", files, total: files.length };
}

test("本轮新增的网站与文档进入产物卡，修改与删除的不算生成", () => {
  const candidates = generatedArtifactCandidates(summary([
    { path: "site/index.html", kind: "add", added: 1, removed: 0 },
    { path: "out/report.pdf", kind: "add", added: 0, removed: 0, binary: true },
    { path: "legacy.htm", kind: "update", added: 1, removed: 1 },
    { path: "deleted.docx", kind: "delete", added: 0, removed: 0 },
    { path: "notes.md", kind: "add", added: 1, removed: 0 },
  ]), [], resolve);
  expect(candidates).toStrictEqual([
    { path: "/tmp/project/site/index.html", kind: "website", fallbackTitle: "index.html" },
    { path: "/tmp/project/out/report.pdf", kind: "pdf", fallbackTitle: "report.pdf" },
  ]);
});

test("present 交付的文件排在前面，任何类型都显示，同一文件只出一张卡", () => {
  const candidates = generatedArtifactCandidates(
    summary([{ path: "out/report.pdf", kind: "add", added: 0, removed: 0 }]),
    [
      { seq: 3, path: "/tmp/project/AGENTS.md", description: "项目说明" },
      { seq: 3, path: "/tmp/project/out/report.pdf" },
      { seq: 5, path: "/tmp/project/AGENTS.md" },
    ],
    resolve,
  );
  expect(candidates).toStrictEqual([
    { path: "/tmp/project/AGENTS.md", kind: "file", fallbackTitle: "AGENTS.md" },
    { path: "/tmp/project/out/report.pdf", kind: "pdf", fallbackTitle: "report.pdf" },
  ]);
  // Windows 上交付的路径是反斜杠、改动记录解析出来的可能混用，去重不看分隔符
  expect(generatedArtifactCandidates(
    { ...summary([{ path: "out/a.docx", kind: "add", added: 0, removed: 0 }]), cwd: "C:\\p" },
    [{ seq: 1, path: "C:\\p\\out\\a.docx" }],
    (cwd, path) => `${cwd}/${path}`,
  )).toHaveLength(1);
  expect(generatedArtifactCandidates(undefined, [{ seq: 1, path: "/x/chart.png" }], resolve))
    .toStrictEqual([{ path: "/x/chart.png", kind: "image", fallbackTitle: "chart.png" }]);
  expect(generatedArtifactCandidates(undefined, [
    { seq: 1, path: "/x/demo.mp4" },
    { seq: 2, path: "/x/voice.mp3" },
  ], resolve)).toStrictEqual([
    { path: "/x/demo.mp4", kind: "video", fallbackTitle: "demo.mp4" },
    { path: "/x/voice.mp3", kind: "audio", fallbackTitle: "voice.mp3" },
  ]);
});

test("产物类型按扩展名判定，隐藏文件与无扩展名不误判", () => {
  expect(generatedArtifactKind("a/b/report.DOC")).toBe("word");
  expect(generatedArtifactKind("a\\b\\sheet.xls")).toBe("excel");
  expect(generatedArtifactKind("Makefile")).toBeNull();
  expect(generatedArtifactKind(".pdf")).toBeNull();
  expect(generatedArtifactKind("archive.pdf.zip")).toBeNull();

  expect(isDocumentArtifactKind("website")).toBe(false);
  expect(isDocumentArtifactKind("file")).toBe(false);
  expect(isDocumentArtifactKind("pdf")).toBe(true);
});

test("前后端认可的文档扩展名保持一致", () => {
  // 前端多认一种类型就会出现"卡片已展示但后端拒绝打开"的割裂状态，必须锁死同一份清单。
  expect([...GENERATED_ARTIFACT_EXTENSIONS].sort()).toStrictEqual([...DOCUMENT_EXTENSIONS].sort());
  for (const extension of DOCUMENT_EXTENSIONS) {
    expect(generatedArtifactKind(`sample.${extension}`)).not.toBeNull();
  }
});

test("网站标题解析实体、压平空白并在空值时回退文件名", () => {
  expect(generatedWebsiteTitle("<!doctype html><TITLE>  Sales &amp; Growth\n2026 </TITLE>", "index.html")).toBe("Sales & Growth 2026");
  expect(generatedWebsiteTitle("<html><head><title> </title></head></html>", "index.html")).toBe("index.html");
  expect(generatedWebsiteTitle(null, "index.html")).toBe("index.html");
});
