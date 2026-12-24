import { beforeEach, expect, it, vi } from "vitest";
import { workspaceFilesService } from "@/services/workspace-files.service";
import { ok, rustError } from "./helpers/rust-host";

// 只替换宿主协议的文件方法（Rust 宿主的核心插件 files），错误类型用真实实现
const remote = vi.hoisted(() => ({ list: vi.fn(), search: vi.fn(), createProjectDirectory: vi.fn() }));
vi.mock("@/services/rust/files.rust", () => ({ ftaiFiles: remote }));
beforeEach(() => vi.clearAllMocks());

it("搜索结果拼出绝对路径，高亮位置原样透传", async () => {
  remote.search.mockReturnValue(ok([
    { root: "C:\\repo", path: "src/Readme.md", fileName: "Readme.md", isDirectory: false, score: 90, indices: [4, 5] },
    { root: "C:\\repo", path: "src", fileName: "src", isDirectory: true, score: 40, indices: [] },
  ]));
  expect(await workspaceFilesService.search("C:\\repo", "Readme", "composer-1")).toEqual([
    { path: "src/Readme.md", fullPath: "C:/repo/src/Readme.md", fileName: "Readme.md", isDir: false, score: 90, indices: [4, 5] },
    { path: "src", fullPath: "C:/repo/src", fileName: "src", isDir: true, score: 40, indices: [] },
  ]);
  expect(remote.search).toHaveBeenCalledWith(["C:\\repo"], "Readme", expect.any(AbortSignal));
});

it("cancelSearch 与同一 token 的新搜索中止进行中的搜索", async () => {
  const signals: AbortSignal[] = [];
  remote.search.mockImplementation((_roots: string[], _query: string, signal: AbortSignal) => {
    signals.push(signal);
    return new Promise((resolve) => { signal.addEventListener("abort", () => { void ok([]).then(resolve); }); });
  });
  const first = workspaceFilesService.search("/repo", "a", "tree-1");
  await vi.waitFor(() => { expect(signals).toHaveLength(1); });
  const second = workspaceFilesService.search("/repo", "ab", "tree-1");
  await vi.waitFor(() => { expect(signals).toHaveLength(2); });
  expect(signals[0]?.aborted).toBe(true);
  await workspaceFilesService.cancelSearch("tree-1");
  expect(signals[1]?.aborted).toBe(true);
  expect(await first).toEqual([]);
  expect(await second).toEqual([]);
});

it("宿主报错向调用方传播，不能伪装成无匹配", async () => {
  remote.search.mockRejectedValue(rustError("ftai-files/search-root-unavailable", { root: "/gone" }));
  await expect(workspaceFilesService.search("/gone", "src")).rejects.toMatchObject({ code: "ftai-files/search-root-unavailable" });
});

it("目录列举：目录在前、不区分大小写排序，条目路径统一 '/' 分隔", async () => {
  remote.list.mockReturnValue(ok([
    { name: "README.md", isDirectory: false, isFile: true },
    { name: "src", isDirectory: true, isFile: false },
    { name: ".env", isDirectory: false, isFile: true },
    { name: ".git", isDirectory: true, isFile: false },
    { name: "package.json", isDirectory: false, isFile: true },
  ]));
  expect(await workspaceFilesService.listDir("/repo/")).toEqual([
    { name: ".git", path: "/repo/.git", isDir: true },
    { name: "src", path: "/repo/src", isDir: true },
    { name: ".env", path: "/repo/.env", isDir: false },
    { name: "package.json", path: "/repo/package.json", isDir: false },
    { name: "README.md", path: "/repo/README.md", isDir: false },
  ]);
  expect(remote.list).toHaveBeenCalledWith("/repo");
});

it("子目录可用相对路径或文件树条目的绝对路径，Windows 根路径同样规范化", async () => {
  remote.list.mockReturnValue(ok([]));
  await workspaceFilesService.listDir("/repo", "src/./lib");
  await workspaceFilesService.listDir("/repo", "/repo/src");
  await workspaceFilesService.listDir("C:\\repo", "src");
  expect(remote.list.mock.calls).toEqual([["/repo/src/lib"], ["/repo/src"], ["C:/repo/src"]]);
});

it("越出工作区根、非绝对根路径与读目录失败返回明确错误码", async () => {
  await expect(workspaceFilesService.listDir("/repo", "..")).rejects.toThrow("workspace_path_outside_root");
  await expect(workspaceFilesService.listDir("/repo", "/repository")).rejects.toThrow("workspace_path_outside_root");
  await expect(workspaceFilesService.listDir("relative/root")).rejects.toThrow("workspace_path_invalid");
  expect(remote.list).not.toHaveBeenCalled();

  remote.list.mockRejectedValue(rustError("ftai-files/unreadable", { path: "/repo/gone", message: "ENOENT" }));
  await expect(workspaceFilesService.listDir("/repo", "gone")).rejects.toThrow("workspace_directory_unavailable");
});

it("新建项目目录原样交给宿主，失败统一为 project_dir_create_failed", async () => {
  remote.createProjectDirectory.mockReturnValue(ok({ name: "Demo", path: "/home/me/Projects/Demo" }));
  expect(await workspaceFilesService.createProjectDir(" Demo ")).toEqual({ name: "Demo", path: "/home/me/Projects/Demo" });
  expect(remote.createProjectDirectory).toHaveBeenCalledWith(" Demo ");

  remote.createProjectDirectory.mockRejectedValue(rustError("ftai-files/project-directory-failed", { message: "EEXIST" }));
  await expect(workspaceFilesService.createProjectDir("notes")).rejects.toThrow("project_dir_create_failed");
});
