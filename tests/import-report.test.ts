import { describe, expect, test } from "vitest";
import type { ImportReport, ImportStatus, ImportStepProgress } from "@/services/import.service.ts";
import { bannerFingerprint, importBanner, importFingerprint, summarizeImport } from "@/stores/import-report.ts";
import { fillLocalState, importedLocalState, legacyUnread } from "@/stores/session-local-state.ts";

function step(kind: string, counts: Partial<ImportStepProgress> = {}): ImportStepProgress {
  return { kind, total: 0, done: 0, imported: 0, skipped: 0, failed: 0, ...counts };
}

const finished = (steps: ImportStepProgress[]): ImportStatus => ({ state: "finished", steps });

describe("导入报告分组", () => {
  test("跳过的原因按对用户的意义分组；失败与整类读不了需要处理；认不出的原因归未导入", () => {
    const status = finished([
      step("credential", { total: 2, done: 1, skipped: 1 }),
      step("config", { error: { code: "legacy-malformed", message: "config.toml is not valid TOML" } }),
      step("session", { total: 5, done: 3, imported: 3, skipped: 1, failed: 1 }),
    ]);
    const report: ImportReport = {
      status,
      items: [
        { kind: "credential", key: "login-token", status: "skipped", reason: "legacy-token-rejected" },
        { kind: "credential", key: "data-source:a", status: "skipped", reason: "data-source-credential-set" },
        { kind: "credential", key: "data-source:x", status: "skipped", reason: "plugin-unavailable" },
        { kind: "preference", key: "remote-control", status: "skipped", reason: "plugin-unavailable" },
        { kind: "session", key: "s1", label: "远程", status: "skipped", reason: "remote-project" },
        { kind: "project", key: "p1", label: "远程项目", status: "skipped", reason: "remote-project" },
        { kind: "session", key: "s2", status: "skipped", reason: "pending" },
        { kind: "session", key: "s3", label: "坏的", status: "failed", error: { code: "session-conflict", message: "exists" } },
        { kind: "session", key: "s4", label: "手机", status: "done", notes: ["remote-control-origin"] },
        { kind: "schedule", key: "a1", status: "skipped", reason: "brand-new-reason" },
      ],
      legacy: { plan: 2, approval: 3 },
    };
    const overview = summarizeImport(status, report);
    expect(overview.attention).toEqual([
      { kind: "config", text: { scope: "failures", key: "legacyMalformed" }, detail: "config.toml is not valid TOML" },
      { kind: "credential", item: { kind: "credential", key: "login-token" }, text: { scope: "reasons", key: "tokenRejected" } },
      // 数据源插件没起来时凭据没导成；偏好里同一个原因（那一行不在组合里）不列
      { kind: "credential", item: { kind: "credential", key: "data-source:x" }, text: { scope: "reasons", key: "dataSourcesUnavailable" } },
      { kind: "session", item: { kind: "session", key: "s3", label: "坏的" }, text: { scope: "failures", key: "sessionConflict" }, detail: "exists" },
    ]);
    expect(overview.unsupported).toEqual([
      { text: "remoteProjectSessions", items: [{ kind: "session", key: "s1", label: "远程" }] },
      { text: "remoteProject", items: [{ kind: "project", key: "p1", label: "远程项目" }] },
      { text: "remoteControlOrigin", items: [{ kind: "session", key: "s4", label: "手机" }] },
      { text: "other", items: [{ kind: "schedule", key: "a1" }] },
    ]);
    expect(overview).toMatchObject({
      imported: [{ kind: "credential", done: 1 }, { kind: "session", done: 3 }],
      existing: 1,
      legacy: 5,
      hasContent: true,
    });
  });

  test("没有旧数据（只有没找到旧令牌那一项）时没有可看的", () => {
    const status = finished([step("credential", { total: 1, skipped: 1 }), step("session")]);
    const report: ImportReport = { status, items: [{ kind: "credential", key: "login-token", status: "skipped", reason: "legacy-token-missing" }], legacy: {} };
    expect(summarizeImport(status, report).hasContent).toBe(false);
  });
});

describe("导入横幅", () => {
  const running = (steps: ImportStepProgress[]): ImportStatus => ({ state: "running", steps });

  test("这一轮真的导入了东西才出现：进行中给会话的进度，跑完等报告取到再给需要处理的项数", () => {
    expect(importBanner(running([step("credential", { total: 1, skipped: 1 })]), null, null)).toBeNull();
    expect(importBanner(running([step("credential", { total: 1, done: 1, imported: 1 })]), null, null)).toEqual({ mode: "running" });
    expect(importBanner(running([step("credential", { done: 1, imported: 1 }), step("session", { total: 10, done: 4, imported: 4 })]), null, null))
      .toEqual({ mode: "running", session: { done: 4, total: 10 } });

    const status = finished([step("session", { total: 2, done: 1, imported: 1, skipped: 1 })]);
    expect(importBanner(status, null, null)).toBeNull();
    const report: ImportReport = { status, items: [{ kind: "session", key: "s", status: "skipped", reason: "remote-project" }], legacy: {} };
    expect(importBanner(status, report, null)).toEqual({ mode: "finished", attention: 0 });
  });

  test("以后启动没有新数据不出现；关掉后同样的结果不再出现，有失败时同样", () => {
    const quiet = finished([step("session", { total: 2, done: 2 })]);
    expect(importBanner(quiet, { status: quiet, items: [], legacy: {} }, null)).toBeNull();

    const failing = finished([step("session", { total: 2, done: 1, failed: 1 })]);
    const report: ImportReport = { status: failing, items: [{ kind: "session", key: "s", status: "failed", error: { code: "legacy-unreadable", message: "busy" } }], legacy: {} };
    expect(importBanner(failing, report, null)).toEqual({ mode: "finished", attention: 1 });
    expect(importBanner(failing, report, importFingerprint(failing))).toBeNull();
    const more = finished([step("session", { total: 3, done: 2, imported: 1, failed: 1 })]);
    expect(importBanner(more, { ...report, status: more }, importFingerprint(failing))).toEqual({ mode: "finished", attention: 1 });
  });

  test("中途停下时提示，没导入东西也提示；关掉后同样的中止不再提示，也不顺带藏掉之后跑完的结果", () => {
    const stopped: ImportStatus = { state: "stopped", steps: [step("credential", { total: 2 })] };
    expect(importBanner(stopped, null, null)).toEqual({ mode: "stopped" });
    const dismissed = bannerFingerprint(stopped, false);
    expect(importBanner(stopped, null, dismissed)).toBeNull();

    const done = finished([step("credential", { total: 2, done: 2, imported: 2 })]);
    expect(importBanner(done, { status: done, items: [], legacy: {} }, dismissed)).toEqual({ mode: "finished", attention: 0 });
    // 跑完的指纹沿用原来的写法，以前关掉的结果照样不再出现
    expect(bannerFingerprint(done, false)).toBe(importFingerprint(done));
  });

  test("导入器没起来时提示，关掉后不再提示；它推来进度后按进度来", () => {
    expect(importBanner(null, null, null, false)).toBeNull();
    expect(importBanner(null, null, null, true)).toEqual({ mode: "unavailable" });
    expect(importBanner(null, null, bannerFingerprint(null, true), true)).toBeNull();
    expect(bannerFingerprint(null, false)).toBeNull();
  });
});

describe("导入的本机状态", () => {
  test("只认草稿与输入历史，类型不对的字段与条目丢掉；旧版的未读另读，交给宿主记", () => {
    expect(importedLocalState({
      draft: "草稿",
      draftGoal: false,
      draftAttachments: [{ id: "a", kind: "file", name: "a.txt", path: "/a.txt", createdAt: 1 }, { id: "b", kind: "video", name: "b", path: "/b", createdAt: 1 }],
      draftSkills: [{ id: "/s/SKILL.md", name: "s", displayName: "S", path: "/s/SKILL.md" }, { id: "x" }],
      draftReferences: [{ id: "r", kind: "pointer", origin: { type: "filePointer", path: "/f" }, createdAt: 1 }, { id: "q", kind: "pointer", origin: {}, createdAt: 1 }],
      promptHistory: ["问", "", 3],
      unreadAfterStream: true,
      scrollTop: 30,
      worktree: { path: "/w" },
    })).toEqual({
      draft: "草稿",
      draftAttachments: [{ id: "a", kind: "file", name: "a.txt", path: "/a.txt", createdAt: 1 }],
      draftSkills: [{ id: "/s/SKILL.md", name: "s", displayName: "S", path: "/s/SKILL.md" }],
      draftReferences: [{ id: "r", kind: "pointer", origin: { type: "filePointer", path: "/f" }, createdAt: 1 }],
      promptHistory: ["问"],
    });
    expect(importedLocalState({ draft: "", promptHistory: [] })).toBeUndefined();
    expect(legacyUnread({ unreadAfterStream: true })).toBe(true);
    expect(legacyUnread({ unreadAfterStream: "yes" })).toBe(false);
  });

  test("并入时只填空着的字段", () => {
    const target = { draft: "新版里写的", promptHistory: undefined };
    expect(fillLocalState(target, { draft: "旧草稿", promptHistory: ["问"] })).toBe(1);
    expect(target).toEqual({ draft: "新版里写的", promptHistory: ["问"] });
  });
});
