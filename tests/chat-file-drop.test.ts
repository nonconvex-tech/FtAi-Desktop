import { describe, it, expect } from "vitest";
import {
  resolveDroppedFilePath,
  extractDroppedFilePaths,
} from "@/lib/dropped-file-paths";

const MAC_ABSOLUTE =
  "/Users/alice/Documents/项目资料/team-agents/agents/ORCHESTRATOR.md";

describe("resolveDroppedFilePath：拖拽文件路径解析", () => {
  it("优先使用 preload 注入的 webUtils.getPathForFile 还原绝对路径（Electron ≥32 无 File.path）", () => {
    // 回归场景：Electron 32+ 移除了 File.path，拖拽 File 只剩 name；
    // 若不调用 getPathForFile，会退回 file.name 变成相对路径，随后在主进程 realpathSync 失败。
    const file = { name: "ORCHESTRATOR.md" };
    expect(resolveDroppedFilePath(file, () => MAC_ABSOLUTE)).toBe(MAC_ABSOLUTE);
  });

  it("getPathForFile 返回空字符串时不再退回 file.name，避免把裸文件名当路径", () => {
    const file = { name: "ORCHESTRATOR.md" };
    expect(resolveDroppedFilePath(file, () => "")).toBe("");
  });

  it("getPathForFile 返回相对路径时拒绝，不交给主进程", () => {
    const file = { name: "ORCHESTRATOR.md" };
    expect(resolveDroppedFilePath(file, () => "agents/ORCHESTRATOR.md")).toBe("");
  });

  it("getPathForFile 抛异常时安全返回空串，不向上传播", () => {
    const file = { name: "ORCHESTRATOR.md" };
    expect(resolveDroppedFilePath(file, () => {
      throw new Error("not a File");
    })).toBe("");
  });

  it("没有 getPathForFile 时仅接受绝对 file.path，拒绝相对路径", () => {
    expect(resolveDroppedFilePath({ name: "x.md", path: MAC_ABSOLUTE })).toBe(MAC_ABSOLUTE);
    expect(resolveDroppedFilePath({ name: "x.md", path: "agents/ORCHESTRATOR.md" })).toBe("");
  });
});

describe("extractDroppedFilePaths：拖拽事件路径提取接线", () => {
  it("通过注入的 getPathForFile 提取绝对路径，并过滤无法解析的相对路径", () => {
    const files = [
      { name: "a.md" },
      { name: "b.md" },
      { name: "c.md" },
    ];
    const provider = (file: { name: string }) => (
      file.name === "a.md" ? MAC_ABSOLUTE : file.name
    );
    expect(extractDroppedFilePaths(files, provider)).toEqual([MAC_ABSOLUTE]);
  });

  it("provider 对单个文件抛异常时跳过该文件，不中断整体", () => {
    const files = [{ name: "a.md" }, { name: "b.md" }];
    const provider = (file: { name: string }) => {
      if (file.name === "a.md") throw new Error("boom");
      return MAC_ABSOLUTE;
    };
    expect(extractDroppedFilePaths(files, provider)).toEqual([MAC_ABSOLUTE]);
  });

  it("文件列表为空或缺失时返回空数组", () => {
    expect(extractDroppedFilePaths(null)).toEqual([]);
    expect(extractDroppedFilePaths([])).toEqual([]);
  });
});
