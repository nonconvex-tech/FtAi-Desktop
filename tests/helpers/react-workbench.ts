import { vi } from "vitest";
import type { WorkbenchServices } from "@/stores/react/workbench";
import { applicationFixture } from "./react-application";
import { normalizeChangeViewOptions } from "@/lib/change-view-options";
export function workbenchFixture() {
  const f = applicationFixture();
  const probe = {
    available: true,
    canInitialize: false,
    repoRoot: "/repo",
    watchPaths: ["/repo"],
    reason: null,
    reasonCode: null,
  };
  const page = {
    repoRoot: "/repo",
    branch: "main",
    changes: [],
    total: 0,
    nextOffset: null,
  };
  const file = {
    exists: true,
    text: "a\nb",
    base64: null,
    mimeType: null,
    tooLarge: false,
  };
  const services = {
    // 默认读不出带哈希的文本：文件只读展示，要测编辑的用例自己给内存磁盘
    files: Object.assign(f.services.content.files, {
      readChecked: vi.fn(async () => Promise.reject(new Error("unreadable"))),
      writeChecked: vi.fn(),
    }),
    tree: {
      listDir: vi.fn(async () => []),
      search: vi.fn(async () => []),
      cancelSearch: vi.fn(async () => {}),
      createProjectDir: vi.fn(),
    },
    git: {
      probe: vi.fn(async () => probe),
      statusPage: vi.fn(async () => page),
      comparisonStatusPage: vi.fn(async () => ({
        ...page,
        reference: "main",
        message: null,
      })),
      diff: vi.fn(async () => "@@ -1 +1 @@\n-a\n+b\n"),
      comparisonDiff: vi.fn(async () => "@@ -1 +1 @@\n-a\n+b\n"),
      fileVersions: vi.fn(async () => ({
        old: file,
        new: { ...file, text: "b\nb" },
      })),
      comparisonOptions: vi.fn(async () => ({
        currentBranch: "task",
        commits: [],
        branches: ["main", "task"],
        localBranches: ["main", "task"],
        defaultBranch: "main",
      })),
      patch: vi.fn(async () => "patch"),
      stage: vi.fn(async () => ({ message: "ok" })),
      unstage: vi.fn(async () => ({ message: "ok" })),
      discard: vi.fn(async () => ({ message: "ok" })),
      stageAll: vi.fn(async () => ({ message: "ok" })),
      unstageAll: vi.fn(async () => ({ message: "ok" })),
      commit: vi.fn(async () => ({ message: "ok" })),
      initialize: vi.fn(async () => ({ message: "ok" })),
    },
    watch: { watch: vi.fn(async () => vi.fn(async () => {})) },
    documents: { open: vi.fn() },
    changes: { ...f.services.content.changes, preview: vi.fn() },
    launcher: {
      targets: vi.fn(async () => []),
      file: vi.fn(async () => {}),
      workspace: vi.fn(async () => {}),
    },
    preferences: {
      read: () => ({
        treeWidth: 240,
        scope: "lastTurn" as const,
        options: normalizeChangeViewOptions(null),
      }),
      writeTreeWidth: vi.fn(),
      writeWorkspaceOpenTarget: vi.fn(),
      writeFileOpenTarget: vi.fn(),
      writeScope: vi.fn(),
      writeOptions: vi.fn(),
    },
  } satisfies Partial<WorkbenchServices>;
  return {
    ...f,
    workbench: services as unknown as WorkbenchServices,
    mocks: services,
  };
}
