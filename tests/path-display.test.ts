import { test, expect } from "vitest";
import {
  displayExternalFilePath,
  displayFilePath,
  displayWorkspaceFilePath,
  isFilePathOutsideRoots,
  normalizeAbsolutePath,
} from "@/lib/path-display.ts";

test("工作区内绝对路径显示为相对路径", () => {
  expect(displayFilePath("/repo/src/main.ts", { cwd: "/repo" })).toBe("src/main.ts");
  expect(displayFilePath("/repo/package.json", { cwd: "/repo" })).toBe("package.json");
});

test("优先相对于仓库根目录展示", () => {
  expect(displayFilePath("/repo/src/features/main.ts", { cwd: "/repo/src", repoRoot: "/repo" })).toBe("src/features/main.ts");
});

test("工作区外路径使用相对表达且不泄露绝对路径", () => {
  expect(displayFilePath("/shared/config.json", { cwd: "/repo" })).toBe("../shared/config.json");
  expect(displayFilePath("C:\\other\\a.ts", { cwd: "D:\\repo" })).toBe("a.ts");
});

test("根目录未知时绝对路径只显示文件名", () => {
  expect(displayFilePath("/private/tmp/generated.txt")).toBe("generated.txt");
  expect(displayFilePath("C:\\repo\\src\\main.ts")).toBe("main.ts");
});

test("相对路径只规范分隔符", () => {
  expect(displayFilePath(".\\src\\main.ts", { cwd: "/repo" })).toBe("src/main.ts");
});

test("文件 tooltip 对项目内路径使用项目相对形式，项目外路径从主目录开始", () => {
  const options = { cwd: "/Users/test/project", homeDir: "/Users/test" };
  expect(displayWorkspaceFilePath("/Users/test/project/notes.md", options)).toBe("notes.md");
  expect(displayWorkspaceFilePath("/Users/test/project/src/main.ts", options)).toBe("src/main.ts");
  expect(displayWorkspaceFilePath("/Users/test/Documents/shared.md", options)).toBe("~/Documents/shared.md");
  expect(displayWorkspaceFilePath("/Volumes/shared/a.ts", options)).toBe("/Volumes/shared/a.ts");
});

test("识别工作区外路径", () => {
  expect(isFilePathOutsideRoots("/repo/src/main.ts", { cwd: "/repo" })).toBe(false);
  expect(isFilePathOutsideRoots("/shared/main.ts", { cwd: "/repo" })).toBe(true);
  expect(isFilePathOutsideRoots("../shared/main.ts", { cwd: "/repo" })).toBe(true);
});

test("工作区外审计路径显示为绝对路径", () => {
  expect(displayExternalFilePath("/shared/main.ts", "/repo")).toBe("/shared/main.ts");
  expect(displayExternalFilePath("../shared/main.ts", "/repo/project")).toBe("/repo/shared/main.ts");
});

test("绝对路径统一为 '/' 写法并折叠 . 与 ..，非绝对路径不处理", () => {
  expect(normalizeAbsolutePath("C:\\repo\\src\\main.ts")).toBe("C:/repo/src/main.ts");
  expect(normalizeAbsolutePath("C:/repo\\src\\.\\..\\main.ts")).toBe("C:/repo/main.ts");
  expect(normalizeAbsolutePath("/repo/src/")).toBe("/repo/src");
  expect(normalizeAbsolutePath("src/main.ts")).toBeNull();
  expect(normalizeAbsolutePath("")).toBeNull();
});
