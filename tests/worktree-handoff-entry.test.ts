import { describe, expect, it } from "vitest";

import {
  canCreateWorktree,
  isIntroSession,
  worktreeHandoffEntryDisabled,
  worktreeHandoffEntryVisible,
  worktreeHandoffMenuOptions,
  worktreeHandoffMode,
  worktreeHandoffProjectPath,
} from "@/lib/worktree-handoff-entry";
import type { Project, Session, WorktreeActiveWorkspace } from "@/types";

const PROJECT: Project = {
  id: "p-1",
  name: "demo",
  createdAt: 0,
  updatedAt: 0,
  folderPath: "/repo/demo",
};

function makeSession(overrides: Partial<Session> = {}): Session {
  return {
    id: "s-1",
    projectId: "p-1",
    title: "t",
    messages: [],
    createdAt: 0,
    updatedAt: 0,
    webSearchEnabled: false,
    ...overrides,
  };
}

function withWorktree(activeWorkspace?: WorktreeActiveWorkspace, overrides: Partial<Session> = {}) {
  return makeSession({
    worktree: {
      id: "w-1",
      path: "/worktrees/w-1",
      branch: "ftai/task",
      baseBranch: "main",
      projectPath: "/repo/demo",
      activeWorkspace,
    },
    ...overrides,
  });
}

/** 可见性的默认输入：对话页、项目内、非新对话页 */
function visibleInput(overrides: Partial<Parameters<typeof worktreeHandoffEntryVisible>[0]> = {}) {
  return {
    isChatView: true,
    session: makeSession(),
    projects: [PROJECT],
    isStreaming: false,
    ...overrides,
  };
}

describe("worktreeHandoffProjectPath", () => {
  it("按 projectId 查到项目目录", () => {
    expect(worktreeHandoffProjectPath(makeSession(), [PROJECT])).toBe("/repo/demo");
  });

  it("无项目对话返回空串", () => {
    expect(worktreeHandoffProjectPath(makeSession({ projectId: null }), [PROJECT])).toBe("");
  });

  it("项目已删除返回空串", () => {
    expect(worktreeHandoffProjectPath(makeSession(), [])).toBe("");
  });

  it("项目没有 folderPath 返回空串", () => {
    const noFolder: Project = { id: "p-1", name: "demo", createdAt: 0, updatedAt: 0 };
    expect(worktreeHandoffProjectPath(makeSession(), [noFolder])).toBe("");
  });

  it("已绑 worktree 时优先用 worktree 记的主仓库路径，项目记录已删也仍可解析", () => {
    // worktree.projectPath 是冗余存储，正是为了项目记录消失后仍能定位主仓库
    expect(worktreeHandoffProjectPath(withWorktree(), [])).toBe("/repo/demo");
  });

  it("会话为空返回空串", () => {
    expect(worktreeHandoffProjectPath(null, [PROJECT])).toBe("");
  });
});

describe("isIntroSession", () => {
  it("pending 且未在流式输出 = 新对话页", () => {
    expect(isIntroSession(makeSession({ pending: true }), false)).toBe(true);
  });

  it("pending 但已在流式输出：输入框已退出 intro 态，这里同步退出", () => {
    expect(isIntroSession(makeSession({ pending: true }), true)).toBe(false);
  });

  it("非 pending 不是新对话页", () => {
    expect(isIntroSession(makeSession(), false)).toBe(false);
  });

  it("会话为空不是新对话页", () => {
    expect(isIntroSession(null, false)).toBe(false);
  });
});

describe("worktreeHandoffEntryVisible", () => {
  it("场景 1：对话页 + 项目内对话 → 可见", () => {
    expect(worktreeHandoffEntryVisible(visibleInput())).toBe(true);
  });

  it("场景 2：对话页 + 无项目对话 → 不可见", () => {
    expect(worktreeHandoffEntryVisible(visibleInput({
      session: makeSession({ projectId: null }),
    }))).toBe(false);
  });

  it("场景 3/4：已安排 / 插件 / 自选等非对话页 → 不可见", () => {
    // 这些页面共用一个判据：activeView 不是 chat。组件里由 navigationStore 传入。
    expect(worktreeHandoffEntryVisible(visibleInput({ isChatView: false }))).toBe(false);
  });

  it("补充：新对话页不展示，无论是否已选项目", () => {
    // 输入框旁已有启动选择器，两个入口不能同时出现
    expect(worktreeHandoffEntryVisible(visibleInput({
      session: makeSession({ pending: true }),
    }))).toBe(false);
    expect(worktreeHandoffEntryVisible(visibleInput({
      session: makeSession({ pending: true, projectId: null }),
    }))).toBe(false);
  });

  it("pending 但已在流式输出：与 introMode 严格互补，此时可见", () => {
    expect(worktreeHandoffEntryVisible(visibleInput({
      session: makeSession({ pending: true }),
      isStreaming: true,
    }))).toBe(true);
  });

  it("没有当前会话 → 不可见", () => {
    expect(worktreeHandoffEntryVisible(visibleInput({ session: null }))).toBe(false);
  });

  it("项目已删除 → 不可见", () => {
    expect(worktreeHandoffEntryVisible(visibleInput({ projects: [] }))).toBe(false);
  });

  it("已绑 worktree 且项目记录已删 → 仍可见", () => {
    expect(worktreeHandoffEntryVisible(visibleInput({
      session: withWorktree(),
      projects: [],
    }))).toBe(true);
  });

  it("可见性不含任何探测结果：同样的输入必定得到同样的输出", () => {
    // 入口的存在性一旦依赖异步探测，切会话时就会先消失再出现。
    // 这条用重复调用锁住「纯函数、无副作用」，防止将来有人把探测塞回来。
    const input = visibleInput();
    expect(worktreeHandoffEntryVisible(input)).toBe(worktreeHandoffEntryVisible(input));
  });
});

describe("worktreeHandoffEntryDisabled", () => {
  const base = { session: makeSession(), isBusy: false, isHandoffRunning: false };

  it("场景 6/9：无阻塞时启用", () => {
    expect(worktreeHandoffEntryDisabled(base)).toBe(false);
  });

  it("已绑 worktree 也启用：能不能建 worktree 的判定不在这一层", () => {
    expect(worktreeHandoffEntryDisabled({ ...base, session: withWorktree() })).toBe(false);
  });

  it("pending 会话禁用", () => {
    expect(worktreeHandoffEntryDisabled({
      ...base,
      session: makeSession({ pending: true }),
    })).toBe(true);
  });

  it("工作树创建失败的阻塞态禁用", () => {
    expect(worktreeHandoffEntryDisabled({
      ...base,
      session: makeSession({
        worktreeCreationFailure: {
          phase: "create",
          plan: { baseBranch: "main" },
          projectPath: "/repo/demo",
        },
      }),
    })).toBe(true);
  });

  it("会话正在跑时禁用", () => {
    expect(worktreeHandoffEntryDisabled({ ...base, isBusy: true })).toBe(true);
  });

  it("交接进行中禁用", () => {
    expect(worktreeHandoffEntryDisabled({ ...base, isHandoffRunning: true })).toBe(true);
  });

  it("没有会话时禁用", () => {
    expect(worktreeHandoffEntryDisabled({ ...base, session: null })).toBe(true);
  });
});

describe("worktreeHandoffMode", () => {
  it("未绑 worktree → 新建", () => {
    expect(worktreeHandoffMode(makeSession())).toBe("create");
  });

  it("已绑且当前在托管工作树 → 可交接回本地", () => {
    expect(worktreeHandoffMode(withWorktree({ kind: "managed" }))).toBe("toLocal");
  });

  it("已绑且当前在本地 → 可交接回工作树", () => {
    expect(worktreeHandoffMode(withWorktree({
      kind: "local",
      path: "/repo/demo",
      displacedCheckout: { kind: "branch", branch: "main" },
    }))).toBe("toManaged");
  });

  it("旧数据缺 activeWorkspace 时按仍在托管工作树解释", () => {
    // 与 normalizeWorktreeActiveWorkspace 的兜底一致：不能猜测任务分支已经迁移
    expect(worktreeHandoffMode(withWorktree(undefined))).toBe("toLocal");
  });
});

describe("canCreateWorktree", () => {
  it("有本地分支说明有提交对象可检出", () => {
    expect(canCreateWorktree({ localBranches: ["main"] })).toBe(true);
  });

  it("空仓库没有任何提交，建不了 worktree", () => {
    expect(canCreateWorktree({ localBranches: [] })).toBe(false);
  });

  it("尚未探测到分支信息时按不可用处理", () => {
    expect(canCreateWorktree(null)).toBe(false);
  });
});

describe("worktreeHandoffMenuOptions", () => {
  it("新建模式：本地选中，工作树可选", () => {
    expect(worktreeHandoffMenuOptions({ mode: "create", canCreate: true })).toEqual([
      { kind: "local", checked: true, enabled: true },
      { kind: "worktree", checked: false, enabled: true },
    ]);
  });

  it("新建模式 + 空仓库：工作树项禁用，本地仍可选", () => {
    expect(worktreeHandoffMenuOptions({ mode: "create", canCreate: false })).toEqual([
      { kind: "local", checked: true, enabled: true },
      { kind: "worktree", checked: false, enabled: false },
    ]);
  });

  it("当前在工作树：工作树选中，本地可选", () => {
    expect(worktreeHandoffMenuOptions({ mode: "toLocal", canCreate: false })).toEqual([
      { kind: "local", checked: false, enabled: true },
      { kind: "worktree", checked: true, enabled: true },
    ]);
  });

  it("当前在本地且已有工作树：工作树项不受 canCreate 影响", () => {
    // 工作树已经存在，不需要再判「能不能建」
    expect(worktreeHandoffMenuOptions({ mode: "toManaged", canCreate: false })).toEqual([
      { kind: "local", checked: true, enabled: true },
      { kind: "worktree", checked: false, enabled: true },
    ]);
  });

  it("顺序固定为 [本地, 工作树]", () => {
    for (const mode of ["create", "toLocal", "toManaged"] as const) {
      const [first, second] = worktreeHandoffMenuOptions({ mode, canCreate: true });
      expect(first.kind).toBe("local");
      expect(second.kind).toBe("worktree");
    }
  });

  it("任何模式下恰好有一项选中", () => {
    for (const mode of ["create", "toLocal", "toManaged"] as const) {
      const options = worktreeHandoffMenuOptions({ mode, canCreate: true });
      expect(options.filter((option) => option.checked)).toHaveLength(1);
    }
  });
});
