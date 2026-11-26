// @vitest-environment jsdom
import { act, createElement as h } from "react";
import { afterEach, expect, it, vi } from "vitest";
import {
  HandoffMilestone,
  OrphanWorktrees,
  WorktreeHandoff,
  WorktreeRecovery,
} from "@/components/react/panels/Worktrees";
import { createWorktreeHandoffTransaction } from "@/lib/worktree-handoff";
import type { WorktreeHandoffPreflight } from "@/services/worktree.service";
import type { WorktreeHandoffMilestone } from "@/types";
import { applicationFixture, hostSession } from "./helpers/react-application";
import { renderFixture, settleRender } from "./helpers/react-render";
vi.mock("@/lib/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
const clean: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const fn of clean.splice(0).reverse()) await fn();
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});
const tree = {
  id: "task",
  path: "/managed/task",
  projectPath: "/repo",
  branch: "task",
  baseBranch: "main",
  activeWorkspace: { kind: "managed" as const },
  createdAt: 1,
};
const preflight: WorktreeHandoffPreflight = {
  ready: true,
  direction: "managedToLocal",
  source: {
    path: "/managed/task",
    name: "task",
    branch: "task",
    head: "a".repeat(40),
    isMain: false,
    isManaged: true,
    exists: true,
    dirty: false,
  },
  target: {
    path: "/repo",
    name: "repo",
    branch: "main",
    head: "b".repeat(40),
    isMain: true,
    isManaged: false,
    exists: true,
    dirty: false,
  },
  issue: null,
};
async function fixture(managed: unknown[] = []) {
  const f = applicationFixture(),
    service = {
      ...f.services.sending.worktree,
      eligibility: vi.fn(async () => ({
        isRepository: true,
        hasCommits: true,
        currentBranch: "main",
      })),
      handoffRecover: vi.fn(async () => ({ status: "rolledBack" as const })),
      handoffAcknowledge: vi.fn(async () => {}),
      handoffPrune: vi.fn(async () => {}),
      listManaged: vi.fn(async () => managed),
    };
  Object.assign(f.services, {
    worktrees: {
      worktree: service,
      git: { comparisonOptions: vi.fn() },
      chat: { switchWorkingDirectory: vi.fn(async () => {}) },
    },
  });
  const r = await renderFixture(f);
  clean.push(r.dispose);
  r.app.workspace.applyProjects({
    ready: true,
    projects: [
      { id: "repo", name: "Repo", folderPath: "/repo", createdAt: 1, updatedAt: 1 },
    ],
  });
  r.app.workspace.applyCatalog({
    ready: true,
    sessions: [hostSession("a", { projectId: "repo", title: "修复登录" })],
    sideChats: [],
  });
  return { ...r, service };
}
const button = (name: string) =>
  [...document.querySelectorAll<HTMLButtonElement>("button")].find(
    (el) =>
      el.textContent?.trim() === name || el.getAttribute("aria-label") === name,
  );
const click = (el: Element) =>
  act(async () => {
    el.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });
const type = (el: HTMLInputElement, value: string) =>
  act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
it("恢复卡片只在交接留下失败时出现；重试回到交接前给出对应提示", async () => {
  const f = await fixture();
  f.app.workspace.bindWorktree("a", tree);
  const tx = createWorktreeHandoffTransaction({
      id: "tx",
      milestoneMessageId: "milestone",
      session: f.app.workspace.getSession("a")!,
      preflight,
      startedAt: 1,
    })!;
  f.app.workspace.bindWorktree("a", { ...tree, handoff: tx });
  await f.render(h(WorktreeRecovery, { sessionId: "a" }));
  // 交接进行中（尚无失败）由里程碑展示，不出恢复卡片。
  expect(f.app.workspace.getSession("a")?.worktree?.handoff?.id).toBe("tx");
  expect(document.querySelector("[role=alert]")).toBeNull();
  f.app.workspace.bindWorktree("a", {
    ...tree,
    handoff: {
      ...tx,
      failure: { code: "worktree_handoff_recovery_failed", detail: "disk" },
    },
  });
  await settleRender();
  const card = document.querySelector("[role=alert]")!;
  expect(card.getAttribute("aria-live")).toBe("assertive");
  expect(card.textContent).toContain("工作区交接需要恢复");
  const notice = vi.spyOn(f.app.foundation.notices, "showNotice");
  await click(button("重试恢复")!);
  await vi.waitFor(() =>
    expect(notice).toHaveBeenCalledWith("success", "已恢复到交接前的工作区", {
      page: true,
    }),
  );
  expect(document.querySelector("[role=alert]")).toBeNull();
});
it("孤儿工作树提示的「去处理」关闭提示并打开设置的工作树页", async () => {
  const f = await fixture([
    { path: "/orphan", projectPath: null, branch: "HEAD", isDirty: true, modifiedMs: 1 },
  ]);
  await vi.waitFor(() =>
    expect(f.app.worktrees!.store.getState().orphanNotice).toBe(true),
  );
  const openSettings = vi.spyOn(f.shell, "openSettings");
  await f.render(h(OrphanWorktrees));
  expect(document.querySelector("[role=dialog]")?.textContent).toContain(
    "工作树需手动处理",
  );
  expect(button("稍后")).toBeTruthy();
  await click(button("去处理")!);
  expect(openSettings).toHaveBeenCalledWith("worktrees");
  expect(f.app.worktrees!.store.getState().orphanNotice).toBe(false);
  expect(document.querySelector("[role=dialog]")).toBeNull();
});
const milestone = (
  patch: Partial<WorktreeHandoffMilestone>,
): WorktreeHandoffMilestone => ({
  transactionId: "tx",
  source: { path: "/repo", name: "repo", kind: "main" },
  target: { path: "/other", name: "other", kind: "external", branch: "feature" },
  taskBranch: "task",
  movedChanges: false,
  status: "running",
  currentStage: "checkoutTarget",
  completedStages: ["preflight", "captureSource", "clearSource", "releaseSource"],
  startedAt: 1,
  updatedAt: 1,
  ...patch,
});
it("交接里程碑按五步展示进度，回到交接前只给说明", async () => {
  const f = await fixture();
  await f.render(h(HandoffMilestone, { value: milestone({}) }));
  const toggle = button("展开或收起工作区交接详情")!;
  // 普通工作区以分支名作为目标名称。
  expect(toggle.textContent).toContain("正在转交给 feature");
  expect(toggle.getAttribute("aria-expanded")).toBe("true");
  const rows = [...document.querySelectorAll(".surface-card > div")].map(
    (row) => row.textContent,
  );
  expect(rows).toEqual([
    "已确认当前没有未提交的更改",
    "已从本地释放任务分支",
    "已在feature检出 task",
    "已将聊天移至feature",
  ]);
  await f.render(
    h(HandoffMilestone, { value: milestone({ status: "rolledBack" }) }),
  );
  expect(toggle.getAttribute("aria-expanded")).toBe("false");
  await click(toggle);
  expect(document.querySelector(".surface-card")?.textContent).toBe(
    "交接没有生效，聊天仍使用交接前的工作区。",
  );
});
it("新建工作树对话框给出分支名校验原因，携带改动为互斥单选", async () => {
  const f = await fixture();
  await f.render(h(WorktreeHandoff, { sessionId: "a" }));
  const trigger = button("选择对话的运行位置")!;
  await act(async () => {
    trigger.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }),
    );
  });
  await settleRender();
  expect(document.querySelector("[role=menu]")?.textContent).toContain("继续至");
  const create = [...document.querySelectorAll("[role=menuitem]")].find(
    (item) => item.textContent === "新建本地工作树",
  )!;
  expect(create.hasAttribute("data-disabled")).toBe(false);
  await click(create);
  await settleRender();
  const dialog = document.querySelector("[role=dialog]")!;
  expect(dialog.textContent).toContain("将对话移交至工作树");
  const input = dialog.querySelector<HTMLInputElement>("#worktree-handoff-branch")!;
  expect(input.value).toBe("ftai/修复登录");
  // 打开时同步进入读取态：对话框的自动聚焦不落在分支输入框上。
  expect(document.activeElement).not.toBe(input);
  expect(dialog.textContent).toContain("将从当前分支 main 创建");
  const radios = [...dialog.querySelectorAll("[role=radio]")];
  expect(radios.map((r) => r.getAttribute("aria-checked"))).toEqual([
    "true",
    "false",
  ]);
  await click(radios[1]);
  expect(radios.map((r) => r.getAttribute("aria-checked"))).toEqual([
    "false",
    "true",
  ]);
  await type(input, "bad name");
  expect(dialog.querySelector("[role=alert]")?.textContent).toBe(
    "分支名不能包含空格",
  );
  expect(button("移交")!.disabled).toBe(true);
  await type(input, "ftai/fix");
  expect(dialog.querySelector("[role=alert]")).toBeNull();
  expect(button("移交")!.disabled).toBe(false);
});

it("转回本地的目标选择是检索组合框：打开高亮已选项，方向键与检索移动高亮，回车选中", async () => {
  const f = await fixture();
  f.app.workspace.bindWorktree("a", tree);
  const workspace = (path: string, name: string) => ({
    ...preflight.target,
    path,
    name,
  });
  f.service.handoffTargets = vi.fn(async () => ({
    source: preflight.source,
    sourceIssue: null,
    targets: [
      { workspace: workspace("/repo", "repo"), available: true, issue: null },
      { workspace: workspace("/other", "other"), available: true, issue: null },
    ],
  }));
  f.service.handoffPreflight = vi.fn(async () => preflight);
  // jsdom 没有 scrollIntoView；方向键移动高亮时组件会把高亮项滚进视口
  const reveal = HTMLElement.prototype.scrollIntoView;
  HTMLElement.prototype.scrollIntoView = vi.fn();
  clean.push(async () => {
    HTMLElement.prototype.scrollIntoView = reveal;
  });
  await f.render(h(WorktreeHandoff, { sessionId: "a" }));
  await act(async () => {
    button("选择对话的运行位置")!.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }),
    );
  });
  await settleRender();
  await click(
    [...document.querySelectorAll("[role=menuitem]")].find(
      (item) => item.textContent === "本地",
    )!,
  );
  await settleRender();
  const trigger = button("选择工作空间")!;
  expect(trigger.textContent).toContain("repo");
  await act(async () => {
    trigger.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0 }));
    trigger.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });
  await settleRender();
  const input = document.querySelector<HTMLInputElement>("[role=combobox]")!;
  const highlighted = () =>
    document.getElementById(input.getAttribute("aria-activedescendant") ?? "")
      ?.textContent;
  expect(highlighted()).toContain("/repo");
  await act(async () => {
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
  });
  expect(highlighted()).toContain("/other");
  await act(async () => {
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
  });
  expect(highlighted()).toContain("/other");
  await type(input, "rep");
  expect(document.querySelectorAll("[role=option]")).toHaveLength(1);
  expect(highlighted()).toContain("/repo");
  await type(input, "oth");
  expect(highlighted()).toContain("/other");
  await act(async () => {
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  });
  await settleRender();
  expect(document.querySelector("[role=combobox]")).toBeNull();
  expect(button("选择工作空间")!.textContent).toContain("other");
});

it("工作树设置中或创建失败时，交接入口转圈并禁用", async () => {
  const f = await fixture();
  await f.render(h(WorktreeHandoff, { sessionId: "a" }));
  const trigger = () => button("选择对话的运行位置")!;
  expect(trigger().disabled).toBe(false);
  let done = () => {};
  await act(async () => {
    done = f.app.workspace.beginWorktreeSetup("a");
  });
  expect(trigger().disabled).toBe(true);
  expect(trigger().querySelector(".animate-spin")).not.toBeNull();
  await act(async () => done());
  expect(trigger().disabled).toBe(false);
  expect(trigger().querySelector(".animate-spin")).toBeNull();
});
