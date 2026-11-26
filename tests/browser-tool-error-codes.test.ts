import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { AppLocale } from "@/i18n";
import {
  BUILTIN_TAB, BUILTIN_USER_TAB, CHROME_TAB,
  builtinContext, call, chromeContext, expectFailureShape, idleBuiltin, run,
} from "./helpers/browser-tool-fixtures";

/**
 * 错误码契约，同时加载两侧。
 *
 * 内部码清单从源码里取（不在测试里手抄）：
 * - 内置：主进程参数校验码（BrowserAgentParamsErrorCode）、控制器码（browser-agent-controller 里的
 *   "browser_agent_*" 字面量）、传输层码（packages/client/app/src/client/lib/ipc.ts 与 packages/shared/ipc/result.ts 里的兜底码）；
 * - Chrome：协议码（ExternalBrowserErrorCode）、动作层码（chrome-agent-controller 里 ActionFailure / err 的字面量）。
 * 工具层自己产生的码（未知工具、缺 consequence、标签页找不到 / 不可用 / 不可关、用户正忙、参数不合法、
 * 不在分组、Chrome 不支持的操作……）由触发场景覆盖：工具层正在重构，没有稳定的源码位置可读。
 *
 * 期望值来自错误码对照表：模型看到的码都以 browser_ 开头；所有新码都有中英文提示；
 * 标「停」的附 nextStep 要求停下来问用户；命令超时、调试器挂不上、弹窗挂着三个码两侧同名，提示与是否停按浏览器分开。
 * 内置弹窗只知道、不代点：内置的 browser_dialog_pending 提示单独写（请用户在 FtAi 窗口里点掉）并要求停下来，Chrome 那句不同；
 * 内置上调用 browser_dialog 报 browser_action_unsupported，没有 invalid-dialog 参数码。
 * Chrome 来源的参数错误缺 field 时补 "arguments"；读取超时的提示不建议操作其它标签页；
 * 对照表外的内部码兜底成 browser_command_failed；「停下来」与「不支持」的说明写成能照做的指令，点名常见的绕路方式。
 * 没有 browser_consequence_required（也没有内部码 consequence_required）；内置来源有 page_navigated
 * （审批后、执行前页面跳走），Chrome 来源有 file_not_found（上传文件不存在）；Chrome 上传不报 browser_action_unsupported；
 * 被自动审查拒绝的提示中英文都有。
 */

const source = (path: string) => readFileSync(path, "utf8");
const unique = (values: string[]) => [...new Set(values)];

/** 内置控制器产生的内部码（去掉 browser_agent_ 前缀）。 */
const BUILTIN_CONTROLLER_CODES = unique(
  [...source("apps/electron/main/browser/browser-agent-controller.ts").matchAll(/"browser_agent_([a-z_]+)"/g)].map((match) => match[1]),
);
/** 内置主进程参数校验码：IPC 层按 browser_agent_${code 里的 - 换成 _} 交回。 */
const BUILTIN_PARAM_CODES = (() => {
  const block = /export type BrowserAgentParamsErrorCode =([^;]+);/.exec(source("packages/shared/browser/agent/browser-agent-ipc-params.ts"))?.[1] ?? "";
  return [...block.matchAll(/"(invalid-[a-z]+)"/g)].map((match) => match[1].replace(/-/g, "_"));
})();
/** 渲染进程传输层的兜底码：不带 browser_agent_ 前缀。 */
const TRANSPORT_CODES = unique([
  ...[...source("packages/client/app/src/client/lib/ipc.ts").matchAll(/code: "([a-z_]+)"/g)].map((match) => match[1]),
  ...[...source("packages/shared/ipc/result.ts").matchAll(/"(unknown_error)"/g)].map((match) => match[1]),
]);
/** Chrome 协议错误码，去掉只给设置页用的三个。 */
const SETTINGS_ONLY = ["chrome_open_failed", "host_binary_missing", "host_install_failed"];
const CHROME_PROTOCOL_CODES = (() => {
  const block = /export type ExternalBrowserErrorCode =([^;]+);/.exec(source("packages/shared/browser/external/protocol.ts"))?.[1] ?? "";
  return [...block.matchAll(/"([a-z_]+)"/g)].map((match) => match[1]).filter((code) => !SETTINGS_ONLY.includes(code));
})();
/** Chrome 动作层自己判定的失败码：ActionFailure(...) 的参数里与 err({ code: "..." }) 里的字面量。 */
const CHROME_ACTION_CODES = (() => {
  const text = source("apps/electron/main/browser/external/chrome-agent-controller.ts");
  const fromFailures = [...text.matchAll(/new ActionFailure\(([^)]*)\)/g)]
    .flatMap((match) => [...match[1].matchAll(/"([a-z_]+)"/g)].map((literal) => literal[1]));
  const fromEnvelopes = [...text.matchAll(/err\(\{ code: "([a-z_]+)"/g)].map((match) => match[1]);
  return unique([...fromFailures, ...fromEnvelopes]);
})();

/** 对照表：内置内部码 → 新码（invalid_* 一律 browser_invalid_params，单列在下面）。 */
const BUILTIN_TABLE: Record<string, string> = {
  unknown_tool: "browser_unknown_tool",
  // 没有内部码 consequence_required（不再有 consequence 参数）
  tab_not_found: "browser_tab_not_found",
  tab_unavailable: "browser_tab_unavailable",
  guest_unavailable: "browser_page_crashed",
  tab_not_closable: "browser_tab_not_closable",
  // 没有 user_busy：agent 不再给用户让路
  file_not_found: "browser_file_not_found",
  no_snapshot: "browser_no_snapshot",
  ref_unknown: "browser_ref_unknown",
  ref_wrong_tab: "browser_ref_wrong_tab",
  node_stale: "browser_node_stale",
  element_occluded: "browser_element_occluded",
  not_select: "browser_not_select",
  option_not_found: "browser_option_not_found",
  wait_timeout: "browser_wait_timeout",
  navigation_failed: "browser_navigation_failed",
  no_history: "browser_no_history",
  command_failed: "browser_command_failed",
  ipc_unavailable: "browser_command_failed",
  ipc_invalid_response: "browser_command_failed",
  unknown_error: "browser_command_failed",
  command_timeout: "browser_command_timeout",
  debugger_failed: "browser_debugger_attach_failed",
  dialog_pending: "browser_dialog_pending",
  // 审批后、执行前页面跳走（主进程核对 expectedOrigin）
  page_navigated: "browser_page_navigated",
  // 坐标动作的两个码，两侧同名
  screenshot_required: "browser_screenshot_required",
  coordinate_out_of_range: "browser_coordinate_out_of_range",
};
const builtinExpected = (code: string) => (code.startsWith("invalid_") ? "browser_invalid_params" : BUILTIN_TABLE[code]);

/** 对照表：Chrome 内部码 → 新码。 */
const CHROME_TABLE: Record<string, string> = {
  unknown_tool: "browser_unknown_tool",
  invalid_params: "browser_invalid_params",
  tab_not_found: "browser_tab_not_found",
  tab_not_in_group: "browser_tab_not_in_group",
  tab_discarded: "browser_tab_discarded",
  no_snapshot: "browser_no_snapshot",
  ref_unknown: "browser_ref_unknown",
  ref_wrong_tab: "browser_ref_wrong_tab",
  node_stale: "browser_node_stale",
  element_occluded: "browser_element_occluded",
  not_select: "browser_not_select",
  option_not_found: "browser_option_not_found",
  wait_timeout: "browser_wait_timeout",
  navigation_failed: "browser_navigation_failed",
  no_history: "browser_no_history",
  command_failed: "browser_command_failed",
  command_timeout: "browser_command_timeout",
  debugger_attach_failed: "browser_debugger_attach_failed",
  dialog_pending: "browser_dialog_pending",
  page_navigated: "browser_page_navigated",
  page_not_readable: "browser_page_not_readable",
  site_access_denied: "browser_site_access_denied",
  read_timeout: "browser_read_timeout",
  page_too_large: "browser_page_too_large",
  debugger_cancelled: "browser_debugger_cancelled",
  command_not_allowed: "browser_command_not_allowed",
  browser_disconnected: "browser_chrome_disconnected",
  protocol_version_mismatch: "browser_chrome_version_mismatch",
  extension_channel_mismatch: "browser_chrome_channel_mismatch",
  unsupported_platform: "browser_chrome_unsupported_platform",
  action_unsupported: "browser_action_unsupported",
  // Chrome 上传的本机文件不存在（动作层判定）
  file_not_found: "browser_file_not_found",
  // 坐标动作的两个码，两侧同名
  screenshot_required: "browser_screenshot_required",
  coordinate_out_of_range: "browser_coordinate_out_of_range",
  // 点停止导致的中止（主进程 endTurn、扩展因轮次结束拒绝）；内置一侧没有这个来源，不进内置表
  turn_stopped: "browser_turn_stopped",
};
/** 对照表「停下问用户」一列（只有 Chrome 来源）。browser_turn_stopped 不在其中。 */
const CHROME_STOP = new Set([
  "browser_tab_discarded", "browser_page_not_readable", "browser_site_access_denied", "browser_read_timeout", "browser_page_too_large",
  "browser_debugger_cancelled", "browser_command_not_allowed", "browser_chrome_disconnected", "browser_chrome_version_mismatch",
  "browser_chrome_channel_mismatch", "browser_chrome_unsupported_platform", "browser_action_unsupported",
  "browser_command_timeout", "browser_debugger_attach_failed",
]);
/** 「停下问用户」一列里内置来源的码：只有弹窗挂着。 */
const BUILTIN_STOP = new Set(["browser_dialog_pending"]);
/** 名字一样、提示与是否停按浏览器分开的码：命令超时、调试器挂不上、弹窗挂着。 */
const PER_BROWSER = new Set(["browser_command_timeout", "browser_debugger_attach_failed", "browser_dialog_pending"]);

/** 对照表里的全部新码。 */
const NEW_CODES = [
  "browser_unknown_tool", "browser_invalid_params", "browser_tab_not_found", "browser_tab_not_in_group",
  // 没有 browser_user_busy；坐标动作的 browser_screenshot_required、browser_coordinate_out_of_range 见末尾
  "browser_tab_unavailable", "browser_page_crashed", "browser_tab_discarded", "browser_tab_not_closable", "browser_file_not_found",
  "browser_no_snapshot", "browser_ref_unknown", "browser_ref_wrong_tab", "browser_node_stale", "browser_element_occluded", "browser_not_select",
  "browser_option_not_found", "browser_wait_timeout", "browser_navigation_failed", "browser_no_history", "browser_command_failed",
  "browser_command_timeout", "browser_debugger_attach_failed", "browser_dialog_pending", "browser_page_navigated", "browser_page_not_readable",
  "browser_site_access_denied", "browser_read_timeout", "browser_page_too_large", "browser_debugger_cancelled", "browser_command_not_allowed",
  "browser_chrome_disconnected", "browser_chrome_version_mismatch", "browser_chrome_channel_mismatch", "browser_chrome_unsupported_platform",
  "browser_action_unsupported",
  "browser_screenshot_required", "browser_coordinate_out_of_range",
  "browser_turn_stopped",
];

/** invalid_* 的 details.field 指出是哪个参数：每个主进程码可能对应的参数。 */
const PARAM_FIELDS: Record<string, string[]> = {
  invalid_target: ["tabId"], invalid_ref: ["ref"], invalid_click: ["button", "clickCount"], invalid_text: ["text"],
  invalid_key: ["key", "modifiers"], invalid_select: ["value"], invalid_upload: ["paths"], invalid_scroll: ["deltaY"],
  invalid_navigation: ["url", "direction"], invalid_wait: ["until", "text"],
};

// 给模型的说明与提示只有英文一份（在 Rust 宿主的 browser 插件里）
const LOCALES: AppLocale[] = ["en-US"];
const CJK = /[一-鿿]/;

/** 内置：主进程（或传输层）以这个内部码失败。 */
async function viaBuiltin(internal: string, locale: AppLocale) {
  const wire = TRANSPORT_CODES.includes(internal) ? internal : `browser_agent_${internal}`;
  const builtin = builtinContext({ locale, invoke: (async () => ({ ok: false, error: { code: wire } })) as never });
  const chrome = chromeContext();
  chrome.context.locale = locale;
  return expectFailureShape(await run(call("browser_snapshot", { tabId: BUILTIN_TAB }), { builtin, chrome: chrome.context }));
}

/** Chrome：动作层以这个内部码失败。 */
async function viaChromeAct(internal: string, locale: AppLocale) {
  const chrome = chromeContext();
  chrome.context.locale = locale;
  chrome.act.mockImplementation(async (params: Record<string, unknown>) => (params.kind === "snapshot" ? { ok: false, error: { code: internal } } : { ok: true, data: null }));
  return expectFailureShape(await run(call("browser_snapshot", { tabId: CHROME_TAB }), { builtin: idleBuiltin(locale), chrome: chrome.context }));
}

/** Chrome：读取以这个内部码失败。 */
async function viaChromeRead(internal: string, locale: AppLocale) {
  const chrome = chromeContext();
  chrome.context.locale = locale;
  chrome.context.browser.readTab.mockResolvedValue({ ok: false, error: { code: internal } });
  return expectFailureShape(await run(call("browser_read", { tabId: CHROME_TAB }), { builtin: idleBuiltin(locale), chrome: chrome.context }));
}

function expectHint(payload: Record<string, any>, locale: AppLocale) {
  expect(typeof payload.hint, `${payload.code} 缺 ${locale} 提示`).toBe("string");
  expect(payload.hint.trim().length).toBeGreaterThan(0);
  expect(payload.hint, `${payload.code} 的英文提示里混进了中文`).not.toMatch(CJK);
}

function expectNextStep(payload: Record<string, any>, locale: AppLocale, stop: boolean) {
  if (!stop) {
    expect(payload, `${payload.code} 不该要求停下来`).not.toHaveProperty("nextStep");
    return;
  }
  expect(typeof payload.nextStep, `${payload.code} 应要求停下来问用户`).toBe("string");
  expect(payload.nextStep).toMatch(/stop/i);
  expect(payload.nextStep).toMatch(/user/i);
}

describe("内部码清单（从源码取）", () => {
  it("清单都取到了（防止正则失效后变成空跑）", () => {
    expect(BUILTIN_CONTROLLER_CODES.length).toBeGreaterThanOrEqual(10);
    expect(BUILTIN_PARAM_CODES.length).toBeGreaterThanOrEqual(10);
    expect(TRANSPORT_CODES).toEqual(expect.arrayContaining(["ipc_unavailable", "ipc_invalid_response", "unknown_error"]));
    expect(CHROME_PROTOCOL_CODES.length).toBeGreaterThanOrEqual(15);
    expect(CHROME_ACTION_CODES.length).toBeGreaterThanOrEqual(8);
  });

  it("内置控制器新增两个内部码：没有历史改报 browser_agent_no_history，弹窗挂着报 browser_agent_dialog_pending", () => {
    expect(BUILTIN_CONTROLLER_CODES).toContain("no_history");
    expect(BUILTIN_CONTROLLER_CODES).toContain("dialog_pending");
  });

  it("内置弹窗处理通道删除后，主进程参数码里不再有 invalid-dialog", () => {
    expect(BUILTIN_PARAM_CODES).not.toContain("invalid_dialog");
  });

  it.each([
    ["内置控制器", BUILTIN_CONTROLLER_CODES, (code: string) => builtinExpected(code)],
    ["内置主进程参数校验", BUILTIN_PARAM_CODES, (code: string) => builtinExpected(code)],
    ["内置传输层", TRANSPORT_CODES, (code: string) => builtinExpected(code)],
    ["Chrome 协议", CHROME_PROTOCOL_CODES, (code: string) => CHROME_TABLE[code]],
    ["Chrome 动作层", CHROME_ACTION_CODES, (code: string) => CHROME_TABLE[code]],
  ] as const)("%s的每个内部码都在对照表里（新增内部码必须同时登记新码）", (_label, codes, expected) => {
    for (const code of codes) expect(expected(code), `内部码 ${code} 不在对照表里`).toBeTruthy();
  });

  it("内置控制器有内部码 page_navigated（审批后页面跳走），Chrome 动作层有 file_not_found（上传文件不存在）", () => {
    expect(BUILTIN_CONTROLLER_CODES).toContain("page_navigated");
    expect(CHROME_ACTION_CODES).toContain("file_not_found");
  });

  it("工具层与动作策略的源码里没有内部码 consequence_required / consequence-required", () => {
    for (const path of [
      "packages/client/app/src/client/services/desktop/browser-tool-builtin.ts", "packages/client/app/src/client/services/desktop/chrome-tool.ts", "packages/client/app/src/client/services/desktop/browser-tool-result.ts",
      "packages/shared/browser/agent/browser-action-policy.ts",
    ]) {
      expect(source(path), path).not.toMatch(/consequence[_-]required/);
    }
  });

  it("两张对照表覆盖的新码与全部新码清单一一对应（测试表自检）", () => {
    const covered = new Set([...Object.values(BUILTIN_TABLE), ...Object.values(CHROME_TABLE), "browser_invalid_params"]);
    expect([...covered].sort()).toEqual([...NEW_CODES].sort());
  });
});

describe("内置：每个内部码都翻成对照表里的新码", () => {
  const builtinCodes = unique([...BUILTIN_CONTROLLER_CODES, "no_history", "dialog_pending", ...BUILTIN_PARAM_CODES, ...TRANSPORT_CODES]);

  for (const locale of LOCALES) {
    it.each(builtinCodes)(`${locale}：%s`, async (internal) => {
      const payload = await viaBuiltin(internal, locale);
      const expected = builtinExpected(internal);
      expect(payload.code).toBe(expected);
      expectHint(payload, locale);
      // 内置来源只有弹窗挂着要求停下来；命令超时、调试器挂不上不停
      expectNextStep(payload, locale, BUILTIN_STOP.has(expected));
      if (expected === "browser_invalid_params") {
        const fields = PARAM_FIELDS[internal];
        expect(typeof payload.details?.field, `${internal} 缺 details.field`).toBe("string");
        if (fields) expect(fields).toContain(payload.details.field);
      }
    });
  }

  it.each(LOCALES)("%s：命令超时的提示按内置写（可以 browser_reload 刷新），不停", async (locale) => {
    const payload = await viaBuiltin("command_timeout", locale);
    expect(payload.hint).toContain("browser_reload");
    expect(payload).not.toHaveProperty("nextStep");
  });

  it("调试器挂不上的提示按内置写（关掉开发者工具后重试），不停", async () => {
    expect((await viaBuiltin("debugger_failed", "en-US")).hint).toMatch(/devtools|developer tools/i);
  });

  it("页面进程没了（browser_page_crashed）：提示刷新", async () => {
    expect((await viaBuiltin("guest_unavailable", "en-US")).hint).toContain("browser_reload");
  });

  // 内置弹窗只能由用户在 FtAi 窗口里点掉，模型不能代点，所以提示不再指向 browser_dialog
  it.each([["en-US", /user/i, /FtAi/]] as const)("%s：弹窗挂着（browser_dialog_pending）的提示按内置写——请用户在 FtAi 窗口里点掉，要求停下来", async (locale, user, ftai) => {
    const payload = await viaBuiltin("dialog_pending", locale);
    expect(payload.code).toBe("browser_dialog_pending");
    expect(payload.hint).toMatch(user);
    expect(payload.hint).toMatch(ftai);
    expect(payload.hint).not.toContain("browser_dialog");
    expectNextStep(payload, locale, true);
  });
});

describe("Chrome：每个内部码都翻成对照表里的新码", () => {
  const chromeCodes = unique([...CHROME_PROTOCOL_CODES, ...CHROME_ACTION_CODES]);

  for (const locale of LOCALES) {
    it.each(chromeCodes)(`${locale}：动作层报 %s`, async (internal) => {
      const payload = await viaChromeAct(internal, locale);
      const expected = CHROME_TABLE[internal];
      expect(payload.code).toBe(expected);
      expectHint(payload, locale);
      expectNextStep(payload, locale, CHROME_STOP.has(expected));
    });

    it.each(["page_navigated", "read_timeout", "site_access_denied", "tab_discarded", "page_not_readable", "tab_not_found", "page_too_large", "tab_not_in_group", "dialog_pending"])(
      `${locale}：读取报 %s`, async (internal) => {
        const payload = await viaChromeRead(internal, locale);
        expect(payload.code).toBe(CHROME_TABLE[internal]);
        expectHint(payload, locale);
        expectNextStep(payload, locale, CHROME_STOP.has(CHROME_TABLE[internal]));
      });
  }

  it("休眠页（browser_tab_discarded）提示不要自动唤醒", async () => {
    expect((await viaChromeAct("tab_discarded", "en-US")).hint).toContain("Do not wake it automatically");
  });
});

// 停止导致的中止报 browser_turn_stopped；debugger_cancelled 只留给用户点横幅「取消」/「✕」与 FtAi 侧「已取消」
describe("browser_turn_stopped", () => {
  it.each([
    ["en-US", /stop/i, /\b(not|n't)\b[^.]*\b(complet|finish|done)|\bincomplete\b/i],
  ] as const)("%s：动作层报 turn_stopped → browser_turn_stopped，提示说这一轮被用户停止、这个动作没有完成；不要求停下来问用户", async (locale, stopped, unfinished) => {
    const payload = await viaChromeAct("turn_stopped", locale as AppLocale);
    expect(payload.code).toBe("browser_turn_stopped");
    expectHint(payload, locale as AppLocale);
    expect(payload.hint).toMatch(stopped);
    expect(payload.hint).toMatch(unfinished);
    expectNextStep(payload, locale as AppLocale, false);
  });

  // 停止报 browser_turn_stopped，所以 debugger_cancelled 的提示不能再说「或这一轮已被停止」（含同义说法）
  it.each([
    ["en-US", /\bturn\b[^.]{0,24}\b(stopped|halted|interrupted|aborted|ended)\b|\b(stopped|halted|interrupted|aborted)\b[^.]{0,24}\bturn\b/i],
  ] as const)("%s：browser_debugger_cancelled 的提示只说用户取消，不再说「或这一轮已被停止」（含同义说法）", async (locale, stopped) => {
    const payload = await viaChromeAct("debugger_cancelled", locale as AppLocale);
    expect(payload.code).toBe("browser_debugger_cancelled");
    expect(payload.hint).not.toMatch(stopped);
    expect(payload.hint, "仍要说明是用户取消了控制").toMatch(/cancel/i);
  });

  it("对照：用户取消（debugger_cancelled）照旧是 browser_debugger_cancelled，照旧要求停下来问用户", async () => {
    const payload = await viaChromeAct("debugger_cancelled", "en-US");
    expect(payload.code).toBe("browser_debugger_cancelled");
    expectNextStep(payload, "en-US", true);
  });
});

describe("连接状态与工具层自己产生的码", () => {
  it.each([
    [{ state: "disconnected" }, "browser_chrome_disconnected"],
    [{ state: "unsupported" }, "browser_chrome_unsupported_platform"],
    [{ state: "version_mismatch", upgrade: "extension", appProtocolVersion: 6, extensionProtocolVersion: 5 }, "browser_chrome_version_mismatch"],
  ])("Chrome 连接状态 %j → %s，要求停下来问用户", async (status, expected) => {
    for (const locale of LOCALES) {
      const chrome = chromeContext();
      chrome.context.locale = locale;
      chrome.context.browser.status.mockResolvedValue({ ok: true, data: status });
      const payload = expectFailureShape(await run(call("browser_snapshot", { tabId: CHROME_TAB }), { builtin: idleBuiltin(locale), chrome: chrome.context }));
      expect(payload.code).toBe(expected);
      expectHint(payload, locale);
      expectNextStep(payload, locale, true);
      if (expected === "browser_chrome_version_mismatch") expect(payload.upgrade).toBe("extension");
    }
  });

  type Scenario = [string, string, () => Promise<Awaited<ReturnType<typeof run>>>];
  const scenarios = (locale: AppLocale): Scenario[] => {
    const builtin = (overrides = {}) => builtinContext({ locale, ...overrides });
    const chrome = () => { const c = chromeContext(); c.context.locale = locale; return c.context; };
    return [
      ["未知工具", "browser_unknown_tool", () => run(call("browser_teleport", { tabId: BUILTIN_TAB }), { builtin: builtin(), chrome: chrome() })],
      ["内置编号不属于本对话", "browser_tab_not_found", () => run(call("browser_read", { tabId: "browser:other" }), { builtin: builtin(), chrome: chrome() })],
      ["认不出的编号", "browser_tab_not_found", () => run(call("browser_read", { tabId: "tab-1" }), { builtin: builtin(), chrome: chrome() })],
      ["Chrome 编号不在分组", "browser_tab_not_in_group", () => run(call("browser_read", { tabId: "external:instance-a:999" }), { builtin: idleBuiltin(locale), chrome: chrome() })],
      ["内置标签页还没挂上", "browser_tab_unavailable", () => run(call("browser_read", { tabId: BUILTIN_TAB }), { builtin: builtin({ resolveTab: async () => ({ status: "unavailable" }) }), chrome: chrome() })],
      ["内置新开标签页没挂上", "browser_tab_unavailable", () => run(call("browser_open", { url: "https://example.com/" }), { builtin: builtin({ openTab: async () => null }), chrome: chrome() })],
      ["内置关用户的页", "browser_tab_not_closable", () => run(call("browser_close", { tabId: BUILTIN_USER_TAB }), { builtin: builtin(), chrome: chrome() })],
      // 没有「内置用户正忙 → browser_user_busy」：不再让路，见 browser-agent-no-yield
      ["内置打开的网址不合法", "browser_invalid_params", () => run(call("browser_open", { url: "javascript:alert(1)" }), { builtin: builtin(), chrome: chrome() })],
      ["内置导航 url 与 direction 都给", "browser_invalid_params", () => run(call("browser_navigate", { tabId: BUILTIN_TAB, url: "https://a.example/", direction: "back" }), { builtin: builtin(), chrome: chrome() })],
      ["Chrome 元素编号不合法", "browser_invalid_params", () => run(call("browser_click", { tabId: CHROME_TAB, ref: "bad" }), { builtin: idleBuiltin(locale), chrome: chrome() })],
      ["Chrome 打开本地文件", "browser_action_unsupported", () => run(call("browser_open", { url: "file:///tmp/a.html", browser: "chrome" }), { builtin: builtin(), chrome: chrome() })],
      ["内置上处理弹窗", "browser_action_unsupported", () => run(call("browser_dialog", { tabId: BUILTIN_TAB, action: "accept" }), { builtin: builtin(), chrome: chrome() })],
    ];
  };

  for (const locale of LOCALES) {
    it.each(scenarios(locale).map(([label, expected, trigger]) => [label, expected, trigger] as const))(`${locale}：%s → %s`, async (_label, expected, trigger) => {
      const payload = expectFailureShape(await trigger());
      expect(payload.code).toBe(expected);
      expectHint(payload, locale);
      expectNextStep(payload, locale, CHROME_STOP.has(expected));
    });
  }

  it("找不到标签页、标签页不可用的提示都让模型先 browser_tabs 确认；不在分组的提示请用户拖进分组", async () => {
    // 按标签取场景，不按下标（场景表增删时不错位）
    const pick = (label: string) => scenarios("en-US").find(([name]) => name === label)!;
    const [, , notFound] = pick("内置编号不属于本对话");
    const [, , unavailable] = pick("内置标签页还没挂上");
    const [, , notInGroup] = pick("Chrome 编号不在分组");
    expect(expectFailureShape(await notFound()).hint).toContain("browser_tabs");
    expect(expectFailureShape(await unavailable()).hint).toContain("browser_tabs");
    expect(expectFailureShape(await notInGroup()).hint).toContain("drag that tab");
  });
});

describe("browser_invalid_params 的 details.field 指出是哪个参数（工具层校验）", () => {
  it.each([
    ["Chrome 元素编号", "browser_click", { tabId: CHROME_TAB, ref: "bad" }, "ref"],
    ["Chrome 鼠标按键", "browser_click", { tabId: CHROME_TAB, ref: "e1", button: "middle" }, "button"],
    ["Chrome 修饰键", "browser_press", { tabId: CHROME_TAB, key: "Enter", modifiers: ["hyper"] }, "modifiers"],
    ["Chrome 滚动量", "browser_scroll", { tabId: CHROME_TAB, deltaY: "x" }, "deltaY"],
    ["Chrome 等待条件", "browser_wait", { tabId: CHROME_TAB, until: "later" }, "until"],
    ["Chrome 弹窗动作", "browser_dialog", { tabId: CHROME_TAB, action: "maybe" }, "action"],
    ["Chrome 打开的网址", "browser_open", { url: "chrome://settings", browser: "chrome" }, "url"],
    ["内置打开的网址", "browser_open", { url: "javascript:alert(1)" }, "url"],
    ["选浏览器", "browser_open", { url: "https://example.com/", browser: "firefox" }, "browser"],
  ])("%s 不合法 → field = %s", async (_label, tool, args, field) => {
    const payload = expectFailureShape(await run(call(tool, args), { builtin: builtinContext(), chrome: chromeContext().context }));
    expect(payload.code).toBe("browser_invalid_params");
    expect(payload.details).toMatchObject({ field });
  });
});

describe("两边遇到同一种错误：名字和提示完全一样（命令超时、调试器挂不上、弹窗挂着除外）", () => {
  const shared: [string, string][] = [
    ["no_snapshot", "no_snapshot"], ["ref_unknown", "ref_unknown"], ["ref_wrong_tab", "ref_wrong_tab"], ["node_stale", "node_stale"],
    ["element_occluded", "element_occluded"], ["not_select", "not_select"], ["option_not_found", "option_not_found"],
    ["wait_timeout", "wait_timeout"], ["navigation_failed", "navigation_failed"], ["no_history", "no_history"],
    ["command_failed", "command_failed"], ["invalid_ref", "invalid_params"],
    // 两边都会报的来源
    ["page_navigated", "page_navigated"], ["file_not_found", "file_not_found"],
  ];

  for (const locale of LOCALES) {
    it.each(shared)(`${locale}：内置 %s 与 Chrome %s`, async (builtinCode, chromeCode) => {
      const fromBuiltin = await viaBuiltin(builtinCode, locale);
      const fromChrome = await viaChromeAct(chromeCode, locale);
      expect(fromBuiltin.code).toBe(fromChrome.code);
      expect(fromBuiltin.hint).toBe(fromChrome.hint);
    });

    it(`${locale}：命令超时、调试器挂不上：名字一样，提示按浏览器分开，Chrome 要求停下来、内置不停`, async () => {
      for (const [builtinCode, chromeCode] of [["command_timeout", "command_timeout"], ["debugger_failed", "debugger_attach_failed"]]) {
        const fromBuiltin = await viaBuiltin(builtinCode, locale);
        const fromChrome = await viaChromeAct(chromeCode, locale);
        expect(PER_BROWSER.has(fromBuiltin.code)).toBe(true);
        expect(fromBuiltin.code).toBe(fromChrome.code);
        expect(fromBuiltin.hint).not.toBe(fromChrome.hint);
        expect(fromBuiltin).not.toHaveProperty("nextStep");
        expect(typeof fromChrome.nextStep).toBe("string");
      }
    });

    // 弹窗挂着不在上面「完全一样」的名单里，按浏览器分开：内置请用户点掉并停，Chrome 提示 browser_dialog、不停
    it(`${locale}：弹窗挂着：名字一样，提示按浏览器分开，内置要求停下来、Chrome 不停`, async () => {
      const fromBuiltin = await viaBuiltin("dialog_pending", locale);
      const fromChrome = await viaChromeAct("dialog_pending", locale);
      expect(PER_BROWSER.has(fromBuiltin.code)).toBe(true);
      expect(fromBuiltin.code).toBe(fromChrome.code);
      expect(fromBuiltin.hint).not.toBe(fromChrome.hint);
      expect(fromChrome.hint).toContain("browser_dialog");
      expect(fromChrome).not.toHaveProperty("nextStep");
      expect(typeof fromBuiltin.nextStep).toBe("string");
    });
  }
});

// —— 参数缺 field、读取超时、兜底码与「停下来」的说明 ——

/** 内置：主进程原样交回这个 wire 码（不加 browser_agent_ 前缀）。 */
async function viaBuiltinWire(wire: string, locale: AppLocale) {
  const builtin = builtinContext({ locale, invoke: (async () => ({ ok: false, error: { code: wire } })) as never });
  const chrome = chromeContext();
  chrome.context.locale = locale;
  return expectFailureShape(await run(call("browser_snapshot", { tabId: BUILTIN_TAB }), { builtin, chrome: chrome.context }));
}

describe("Chrome 来源的 browser_invalid_params 缺 details.field 时补 \"arguments\"", () => {
  for (const locale of LOCALES) {
    it(`${locale}：动作层报不带 details 的 invalid_params → details.field = "arguments"`, async () => {
      const payload = await viaChromeAct("invalid_params", locale);
      expect(payload.code).toBe("browser_invalid_params");
      expect(payload.details).toEqual({ field: "arguments" });
    });

    it(`${locale}：读取报不带 details 的 invalid_params → details.field = "arguments"`, async () => {
      const payload = await viaChromeRead("invalid_params", locale);
      expect(payload.code).toBe("browser_invalid_params");
      expect(payload.details).toEqual({ field: "arguments" });
    });

    it(`${locale}：用 Chrome 打开网页时通道报不带 details 的 invalid_params → details.field = "arguments"`, async () => {
      const chrome = chromeContext();
      chrome.context.locale = locale;
      chrome.context.browser.openTab.mockResolvedValue({ ok: false, error: { code: "invalid_params" } });
      const payload = expectFailureShape(await run(call("browser_open", { url: "https://example.com/report", browser: "chrome" }), { builtin: idleBuiltin(locale), chrome: chrome.context }));
      expect(payload.code).toBe("browser_invalid_params");
      expect(payload.details).toEqual({ field: "arguments" });
    });
  }
});

describe("读取超时（browser_read_timeout）保留「停」，提示里不再建议操作其它标签页", () => {
  for (const locale of LOCALES) {
    it.each([["读取", viaChromeRead], ["动作层", viaChromeAct]] as const)(`${locale}：%s报 read_timeout`, async (_label, via) => {
      const payload = await via("read_timeout", locale);
      expect(payload.code).toBe("browser_read_timeout");
      expect(payload.hint).not.toMatch(/other tabs/i);
      expectNextStep(payload, locale, true);
    });
  }
});

describe("对照表外的内部码兜底成 browser_command_failed", () => {
  for (const locale of LOCALES) {
    it.each([
      ["内置主进程报一个新的 browser_agent_* 码", () => viaBuiltin("brand_new_failure", locale)],
      ["内置传输层交回一个不认识的码", () => viaBuiltinWire("mystery_failure", locale)],
      ["Chrome 动作层报一个不认识的码", () => viaChromeAct("brand_new_failure", locale)],
      ["Chrome 读取报一个不认识的码", () => viaChromeRead("brand_new_failure", locale)],
    ] as const)(`${locale}：%s → browser_command_failed，有提示、不要求停`, async (_label, trigger) => {
      const payload = await trigger();
      expect(payload.code).toBe("browser_command_failed");
      expectHint(payload, locale);
      expectNextStep(payload, locale, false);
    });
  }
});

/** 「停下来」的说明要能照做——这一轮不再调用任何工具，并点名常见的绕路方式（不分大小写）。 */
const STOP_KEYWORDS = [/do not call any other tools/i, /command line/i, /local file/i, /local web server/i, /web search/i];

describe("出错停下来时不许绕路：nextStep 写成能照做的指令", () => {
  for (const locale of LOCALES) {
    // Chrome 出错（stopOnFailure）与内置出错（stopOnFailureBuiltin）两句都要覆盖到
    it.each([
      ["Chrome 断开", () => viaChromeAct("browser_disconnected", locale)],
      ["Chrome 读取超时", () => viaChromeRead("read_timeout", locale)],
      ["Chrome 打开本地文件（不支持）", () => run(call("browser_open", { url: "file:///tmp/a.html", browser: "chrome" }), { builtin: builtinContext({ locale }), chrome: (() => { const c = chromeContext(); c.context.locale = locale; return c.context; })() }).then(expectFailureShape)],
      ["内置弹窗挂着", () => viaBuiltin("dialog_pending", locale)],
      ["内置上处理弹窗（不支持）", () => run(call("browser_dialog", { tabId: BUILTIN_TAB, action: "accept" }), { builtin: builtinContext({ locale }), chrome: (() => { const c = chromeContext(); c.context.locale = locale; return c.context; })() }).then(expectFailureShape)],
    ] as const)(`${locale}：%s 的 nextStep 写明这一轮不再调用任何工具，点名命令行、本地文件、本地网页服务、网页搜索`, async (_label, trigger) => {
      const payload = await trigger();
      expect(typeof payload.nextStep, `${payload.code} 应要求停下来`).toBe("string");
      for (const keyword of STOP_KEYWORDS) expect(payload.nextStep, `${payload.code} 的 nextStep`).toMatch(keyword);
    });
  }
});

describe("「这个浏览器不支持此操作」的提示写明不要变通", () => {
  for (const locale of LOCALES) {
    const chrome = () => { const c = chromeContext(); c.context.locale = locale; return c.context; };
    it.each([
      ["用 Chrome 打开本地文件", () => run(call("browser_open", { url: "file:///tmp/a.html", browser: "chrome" }), { builtin: builtinContext({ locale }), chrome: chrome() })],
      ["内置上处理弹窗", () => run(call("browser_dialog", { tabId: BUILTIN_TAB, action: "accept" }), { builtin: builtinContext({ locale }), chrome: chrome() })],
    ] as const)(`${locale}：%s → browser_action_unsupported，提示含「不要变通」/ do not work around`, async (_label, trigger) => {
      const payload = expectFailureShape(await trigger());
      expect(payload.code).toBe("browser_action_unsupported");
      expect(payload.hint).toMatch(/do not work around/i);
    });
  }
});

// —— 页面跳走、上传文件不存在与自动审查 ——

describe("页面跳走与上传文件不存在的码", () => {
  for (const locale of LOCALES) {
    it(`${locale}：内置主进程报 page_navigated → browser_page_navigated，有提示、不要求停`, async () => {
      const payload = await viaBuiltin("page_navigated", locale);
      expect(payload.code).toBe("browser_page_navigated");
      expectHint(payload, locale);
      expectNextStep(payload, locale, false);
    });

    it(`${locale}：Chrome 动作层报 file_not_found → browser_file_not_found，有提示、不要求停`, async () => {
      const payload = await viaChromeAct("file_not_found", locale);
      expect(payload.code).toBe("browser_file_not_found");
      expectHint(payload, locale);
      expectNextStep(payload, locale, false);
    });
  }
});

describe("被自动审查拒绝的提示中英文都有", () => {
  it.each(LOCALES)("%s：{ status: declined, by: auto_review, reason } 加提示", async (locale) => {
    const builtin = builtinContext({ locale, requestPermission: (async () => ({ result: "reviewDenied", reason: "理由" })) as never });
    const chrome = chromeContext();
    chrome.context.locale = locale;
    const response = await run(call("browser_open", { url: "https://example.com/" }), { builtin, chrome: chrome.context });
    const payload = JSON.parse((response?.contentItems[0] as { text: string }).text);
    expect(payload).toMatchObject({ status: "declined", by: "auto_review", reason: "理由" });
    expect(typeof payload.hint).toBe("string");
    expect(payload.hint).not.toMatch(CJK);
  });
});
