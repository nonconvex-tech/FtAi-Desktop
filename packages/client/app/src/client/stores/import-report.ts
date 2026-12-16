/**
 * 旧版数据导入的报告怎么给人看（纯函数，见 import.store.ts）：把宿主给的进度与报告分成几组，以及横幅该不该出现。
 *
 * 跳过的原因按对用户的意义分组：
 * - `attention` 需要处理：用户做点什么就能导进来，或者该知道没导成（失败、整类读不了）；
 * - `unsupported` 未导入：新版不支持或不迁移的，列出来让用户知道；导入了但带说明的（手机端建的会话等）也在这里；
 * - `existing` 新版里已经有、没有覆盖的：只给数量；
 * - `hidden` 不列：没有可导的、旧版里本来就不生效的（没有旧令牌、新建后没发出的会话等）。
 * 认不出的原因归「未导入」：宁可多列，也不悄悄藏掉。
 */
import type { ImportFailure, ImportReport, ImportReportItem, ImportStatus } from "@/services/import.service";
import { getManagedModelExtension } from "@/lib/managed-provider-registry";

/**
 * 原因的分组与说明文案：existing、hidden 不显示说明；attention、unsupported 的说明二选一，
 * `text` 是 `settings.import.reasons.<text>` 的键，`literal` 是扩展提供的已翻译文案。
 */
type ReasonRule =
  | { readonly group: "existing" | "hidden" }
  | { readonly group: "attention" | "unsupported"; readonly text: string }
  | { readonly group: "attention" | "unsupported"; readonly literal: string };

const EXISTING: ReasonRule = { group: "existing" };
const HIDDEN: ReasonRule = { group: "hidden" };
const attention = (text: string): ReasonRule => ({ group: "attention", text });
const unsupported = (text: string): ReasonRule => ({ group: "unsupported", text });

const REASONS: Readonly<Record<string, ReasonRule>> = {
  "data-source-credential-set": EXISTING,
  "mcp-server-exists": EXISTING,
  "mcp-oauth-exists": EXISTING,
  "default-model-set": EXISTING,

  "signed-in": HIDDEN,
  "legacy-token-missing": HIDDEN,
  "data-source-id-invalid": HIDDEN,
  "mcp-oauth-server-missing": HIDDEN,
  pending: HIDDEN,
  "provider-unavailable": HIDDEN,
  "plugin-manager-unavailable": HIDDEN,
  "plugin-unavailable": HIDDEN,
  "feature-disabled": HIDDEN,

  "legacy-token-rejected": attention("tokenRejected"),
  "mcp-oauth-unusable": attention("mcpOAuthUnusable"),
  "project-directory-missing": attention("projectDirectoryMissing"),

  "remote-project": unsupported("remoteProject"),
  "auth-json-unsupported": unsupported("authJson"),
  "secrets-unsupported": unsupported("secrets"),
  "tauri-snapshot-unsupported": unsupported("tauriSnapshot"),
  "provider-protocol-unsupported": unsupported("providerInvalid"),
  "provider-base-url-invalid": unsupported("providerInvalid"),
  "provider-no-models": unsupported("providerInvalid"),
  "mcp-name-invalid": unsupported("mcpInvalid"),
  "mcp-config-invalid": unsupported("mcpInvalid"),
  "mcp-plaintext-token": unsupported("mcpPlaintextToken"),
  "mcp-remote-env": unsupported("mcpRemoteEnv"),
  "hooks-unsupported": unsupported("hooks"),
  "profile-unsupported": unsupported("profiles"),
  "pack-mcp-unsupported": unsupported("packMcp"),
  "project-config-unsupported": unsupported("projectConfig"),
  "local-changes-too-large": unsupported("localChangesTooLarge"),
  "goals-malformed": unsupported("goalsMalformed"),
  "schedule-rule-invalid": unsupported("scheduleRule"),
  "schedule-rule-unsupported": unsupported("scheduleRule"),
  "schedule-invalid": unsupported("scheduleInvalid"),
  "schedule-target-missing": unsupported("scheduleTarget"),
  "schedule-target-skipped": unsupported("scheduleTarget"),
};

/** 同一个原因在某一类里另有归属（键为 `<类别>/<原因>`）。 */
const KIND_REASONS: Readonly<Record<string, ReasonRule>> = {
  // 数据源插件没起来：旧版的数据源凭据没能导入，不是没有可导的
  "credential/plugin-unavailable": attention("dataSourcesUnavailable"),
  "session/remote-project": unsupported("remoteProjectSessions"),
};

/** 导入了但带说明的（台账的 `notes`）→ 说明文案。 */
const NOTES: Readonly<Record<string, string>> = {
  "remote-control-origin": "remoteControlOrigin",
  "schedule-hourly-phase": "scheduleHourlyPhase",
};

/** 失败的错误码 → 说明文案（`settings.import.failures.<text>`）；认不出的是 `unexpected`。 */
const FAILURES: Readonly<Record<string, string>> = {
  "legacy-malformed": "legacyMalformed",
  "legacy-unreadable": "legacyUnreadable",
  "session-conflict": "sessionConflict",
  "provider-rejected": "providerRejected",
  "plugin-disable-failed": "pluginDisableFailed",
  "project-not-imported": "dependencyMissing",
  "session-not-imported": "dependencyMissing",
  "provider-not-imported": "dependencyMissing",
  "session-busy": "sessionBusy",
};

/** 报告里认出一项的身份：类别、键与显示名（显示名由页面按类别与键补全）。 */
export interface ImportItemRef {
  readonly kind: string;
  readonly key: string;
  readonly label?: string;
}

/** 需要处理的一行：一项（或整类读不了时的一类）与它的说明。 */
export interface ImportAttentionEntry {
  readonly kind: string;
  /** 整类读不了时没有。 */
  readonly item?: ImportItemRef;
  /** `settings.import.reasons.*` 或 `settings.import.failures.*` 下的键，或扩展直接给出的已本地化文本。 */
  readonly text:
    | { readonly scope: "reasons" | "failures"; readonly key: string }
    | { readonly scope: "literal"; readonly value: string };
  /** 失败时宿主给的原因（技术说明，作详情）。 */
  readonly detail?: string;
}

/** 未导入的一行：同一说明下的几项。 */
export interface ImportListedGroup {
  /** `settings.import.reasons.*` 下的键；认不出的原因为 `other`；若提供 `literal` 则直接展示。 */
  readonly text: string;
  readonly literal?: string;
  readonly items: readonly ImportItemRef[];
}

export interface ImportOverview {
  /** 按执行顺序，导入过的类别与数量（含以前几轮的）。 */
  readonly imported: readonly { readonly kind: string; readonly done: number }[];
  readonly attention: readonly ImportAttentionEntry[];
  readonly unsupported: readonly ImportListedGroup[];
  /** 新版里已有、没有覆盖的项数。 */
  readonly existing: number;
  /** 会话里新版不显示的旧内容条数。 */
  readonly legacy: number;
  /** 有东西可看：导入过、或有要列出的项。没有旧数据的用户不显示页面。 */
  readonly hasContent: boolean;
}

function ruleOf(item: ImportReportItem): ReasonRule {
  const reason = item.reason ?? "";
  const builtin = KIND_REASONS[`${item.kind}/${reason}`] ?? REASONS[reason];
  if (builtin) return builtin;
  const extended = getManagedModelExtension()?.importReport?.classifyReason(item.kind, reason);
  if (extended) {
    return "text" in extended ? { group: extended.group, literal: extended.text } : { group: extended.group };
  }
  return unsupported("other");
}

function refOf(item: ImportReportItem): ImportItemRef {
  return { kind: item.kind, key: item.key, ...(item.label === undefined ? {} : { label: item.label }) };
}

function failureEntry(kind: string, failure: ImportFailure, item?: ImportItemRef): ImportAttentionEntry {
  return { kind, ...(item === undefined ? {} : { item }), text: { scope: "failures", key: FAILURES[failure.code] ?? "unexpected" }, detail: failure.message };
}

/**
 * 进度与报告分组。
 * @param status - 当前进度。
 * @param report - 这一轮的报告；还没取到（正在跑）时为 null，只给进度里的数量。
 */
export function summarizeImport(status: ImportStatus, report: ImportReport | null): ImportOverview {
  const attentionEntries: ImportAttentionEntry[] = status.steps
    .filter((step) => step.error !== undefined)
    .map((step) => failureEntry(step.kind, step.error!));
  const listed = new Map<string, { text: string; literal?: string; items: ImportItemRef[] }>();
  const list = (text: string, item: ImportReportItem, literal?: string) => {
    const mapKey = literal !== undefined ? `literal:${literal}` : text;
    const prev = listed.get(mapKey);
    if (prev) prev.items.push(refOf(item));
    else listed.set(mapKey, { text, ...(literal !== undefined ? { literal } : {}), items: [refOf(item)] });
  };
  let existing = 0;
  for (const item of report?.items ?? []) {
    if (item.status === "failed") {
      attentionEntries.push(failureEntry(item.kind, item.error ?? { code: "unexpected", message: "" }, refOf(item)));
      continue;
    }
    if (item.status === "done") {
      for (const note of item.notes ?? []) list(NOTES[note] ?? "other", item);
      continue;
    }
    const rule = ruleOf(item);
    if (rule.group === "existing") existing += 1;
    else if (rule.group === "attention") {
      attentionEntries.push({
        kind: item.kind,
        item: refOf(item),
        text: "literal" in rule ? { scope: "literal", value: rule.literal } : { scope: "reasons", key: rule.text },
      });
    } else if (rule.group === "unsupported") {
      if ("literal" in rule) list("other", item, rule.literal);
      else list(rule.text, item);
    }
  }
  const imported = status.steps.filter((step) => step.done > 0).map((step) => ({ kind: step.kind, done: step.done }));
  const unsupportedGroups = [...listed.values()];
  return {
    imported,
    attention: attentionEntries,
    unsupported: unsupportedGroups,
    existing,
    legacy: Object.values(report?.legacy ?? {}).reduce((sum, count) => sum + count, 0),
    hasContent: imported.length > 0 || attentionEntries.length > 0 || unsupportedGroups.length > 0,
  };
}

function totals(status: ImportStatus) {
  return {
    imported: status.steps.reduce((sum, step) => sum + step.imported, 0),
    failed: status.steps.reduce((sum, step) => sum + step.failed + (step.error === undefined ? 0 : 1), 0),
  };
}

/** 一轮结果的指纹：关掉横幅时记下，同样的结果不再提示。 */
export function importFingerprint(status: ImportStatus): string {
  return status.steps.map((step) => `${step.kind}:${String(step.done)}:${String(step.failed)}:${step.error?.code ?? ""}`).join(",");
}

/** 导入器没起来时横幅的指纹：关掉后不再提示，直到它起来过一次又出问题。 */
const UNAVAILABLE_FINGERPRINT = "unavailable";

/**
 * 当前横幅的指纹（关掉时记下）：中止的一轮与跑完的一轮分开记，关掉中止的提示不会顺带藏掉之后跑完的结果。
 * @param unavailable - 导入器该在却没起来（见 import.store.ts）。
 */
export function bannerFingerprint(status: ImportStatus | null, unavailable: boolean): string | null {
  if (status === null) return unavailable ? UNAVAILABLE_FINGERPRINT : null;
  return status.state === "stopped" ? `stopped|${importFingerprint(status)}` : importFingerprint(status);
}

export type ImportBanner =
  /** 正在导入；`session` 是会话这一类开始后的进度。 */
  | { readonly mode: "running"; readonly session?: { readonly done: number; readonly total: number } }
  /** 这一轮跑完；`attention` 是需要处理的项数。 */
  | { readonly mode: "finished"; readonly attention: number }
  /** 这一轮中途停下（台账写不进去等），下次启动接着导入。 */
  | { readonly mode: "stopped" }
  /** 导入器该在却没起来，旧版数据没有导入。 */
  | { readonly mode: "unavailable" };

/**
 * 横幅：只在这一轮真的导入了东西、或有失败时出现（以后每次启动没有新数据就不打扰）；
 * 跑完后显示结果，直到用户关掉，关掉后同样的结果（指纹相同）不再提示。跑完的结果要等报告取到才显示，需要处理的项数才对。
 * 这一轮中止、或导入器没起来时也提示，同样可以关掉。
 * @param dismissed - 上次关掉横幅时的指纹。
 * @param unavailable - 导入器该在却没起来（见 import.store.ts）。
 */
export function importBanner(
  status: ImportStatus | null,
  report: ImportReport | null,
  dismissed: string | null,
  unavailable = false,
): ImportBanner | null {
  const fingerprint = bannerFingerprint(status, unavailable);
  if (status === null) return unavailable && fingerprint !== dismissed ? { mode: "unavailable" } : null;
  if (status.state === "stopped") return fingerprint === dismissed ? null : { mode: "stopped" };
  const { imported, failed } = totals(status);
  if (status.state === "running") {
    if (imported === 0) return null;
    const session = status.steps.find((step) => step.kind === "session" && step.total > 0);
    return session === undefined ? { mode: "running" } : { mode: "running", session: { done: session.done, total: session.total } };
  }
  if (status.state !== "finished" || report?.status.state !== "finished") return null;
  if ((imported === 0 && failed === 0) || fingerprint === dismissed) return null;
  return { mode: "finished", attention: summarizeImport(status, report).attention.length };
}
