import type { Session, SessionDraft } from "@/types";

/**
 * 会话的本机状态：宿主不知道、只在渲染进程里用的字段，存在渲染进程的偏好里（按会话 id 索引）。
 * 会话本体（列表、标题、项目、归档、置顶、模型与权限、上下文用量、历史）在宿主上，见 session.service.ts。
 * 其中输入框的草稿与输入历史（{@link SESSION_DRAFT_FIELDS}）在工作区的草稿 store 里，worktree 两项在会话对象上，写盘时合成一份。
 */
export const SESSION_LOCAL_STATE_KEY = "session:local-state";

/** 输入框的草稿与输入历史；导入器给出的旧版本机状态也只认这几项。 */
export const SESSION_DRAFT_FIELDS = [
  "draft",
  "draftGoal",
  "draftAttachments",
  "draftReferences",
  "draftReviewComments",
  "draftSkills",
  "promptHistory",
] as const satisfies readonly (keyof SessionDraft)[];

/** 挂在会话对象上的本机字段。 */
const SESSION_FIELDS = ["worktree", "worktreeCreationFailure", "serviceTier", "batchDeadlineMinutes"] as const satisfies readonly (keyof Session)[];

export const SESSION_LOCAL_FIELDS = [...SESSION_DRAFT_FIELDS, ...SESSION_FIELDS] as const;

export type SessionLocalState = SessionDraft & Partial<Pick<Session, (typeof SESSION_FIELDS)[number]>>;

/** 把 from 里有值的字段拷到 to；字段名带类型，字段表与类型漂移时编译不过。 */
function copyDefined<K extends keyof SessionLocalState>(
  from: Pick<SessionLocalState, K>,
  to: Pick<SessionLocalState, K>,
  fields: readonly K[],
): void {
  for (const field of fields) if (from[field] !== undefined) to[field] = from[field];
}

/** 合成一个会话的本机状态：会话对象上的 worktree 两项加上它的草稿。 */
export function composeLocalState(session: Session, draft: SessionDraft): SessionLocalState {
  const state: SessionLocalState = { ...draft };
  copyDefined(session, state, SESSION_FIELDS);
  return state;
}

/** 本机状态拆回两处：草稿与会话对象上的字段（没有值的字段也列出，便于覆盖写）。 */
export function splitLocalState(state: SessionLocalState): { draft: SessionDraft; session: Pick<Session, (typeof SESSION_FIELDS)[number]> } {
  const draft: SessionDraft = {};
  copyDefined(state, draft, SESSION_DRAFT_FIELDS);
  return { draft, session: { worktree: state.worktree, worktreeCreationFailure: state.worktreeCreationFailure } };
}

/** 取出有值的本机字段；都没有时为 undefined，偏好里只留有内容的会话。 */
export function localStateOf(state: SessionLocalState): SessionLocalState | undefined {
  const result: SessionLocalState = {};
  copyDefined(state, result, SESSION_LOCAL_FIELDS);
  return Object.keys(result).length > 0 ? result : undefined;
}

const MOVED_FIELDS = [...SESSION_DRAFT_FIELDS, "worktree"] as const;

/**
 * 新会话接替旧会话（编辑重发）时搬过去的本机状态：输入框的草稿与输入历史、worktree 绑定、
 * 来源标记。worktree 创建失败只属于旧会话。worktree 绑定从旧会话上拿掉：归档旧会话时会清理它的 worktree。
 */
export function moveLocalState(from: SessionLocalState, to: SessionLocalState): void {
  copyDefined(from, to, MOVED_FIELDS);
  from.worktree = undefined;
}

/** 偏好里读回的值不受类型约束：只认表里的字段，其余丢掉。 */
export function restoreLocalState(target: SessionLocalState, saved: unknown): void {
  if (typeof saved !== "object" || saved === null) return;
  // 偏好里的值来自磁盘，类型未经校验：按字段表挑出来，类型断言只在这个边界上。
  const record = target as Record<string, unknown>;
  for (const field of SESSION_LOCAL_FIELDS) {
    const value = (saved as Record<string, unknown>)[field];
    if (value !== undefined) record[field] = value;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasStrings(value: Record<string, unknown>, keys: readonly string[]): boolean {
  return keys.every((key) => typeof value[key] === "string");
}

function hasNumbers(value: Record<string, unknown>, keys: readonly string[]): boolean {
  return keys.every((key) => typeof value[key] === "number" && Number.isFinite(value[key]));
}

/** 草稿里各类条目必须有的字段：界面按它们渲染与发送，缺了的条目丢掉，不让一条坏数据弄坏整个输入框。 */
const ENTRY_CHECKS = {
  draftAttachments: (entry: Record<string, unknown>) =>
    hasStrings(entry, ["id", "name", "path"]) && (entry.kind === "file" || entry.kind === "image") && hasNumbers(entry, ["createdAt"]),
  draftReferences: (entry: Record<string, unknown>) =>
    hasStrings(entry, ["id"]) && (entry.kind === "snapshot" || entry.kind === "pointer")
    && isRecord(entry.origin) && ["message", "file", "filePointer"].includes(entry.origin.type as string) && hasNumbers(entry, ["createdAt"]),
  draftReviewComments: (entry: Record<string, unknown>) =>
    hasStrings(entry, ["id", "path", "comment", "snapshot", "sourceIdentity", "scopeId", "contextIdentity"])
    && (entry.origin === "review" || entry.origin === "file") && (entry.side === "left" || entry.side === "right")
    && hasNumbers(entry, ["startLine", "endLine", "createdAt"]),
  draftSkills: (entry: Record<string, unknown>) => hasStrings(entry, ["id", "name", "displayName", "path"]),
} satisfies Partial<Record<(typeof SESSION_DRAFT_FIELDS)[number], (entry: Record<string, unknown>) => boolean>>;

/**
 * 校验导入器给出的一个会话的本机状态（`importService.localStates`）：只认草稿与输入历史，滚动位置与 worktree 不导入；未读改由宿主记，见 legacyUnread。只认上面的字段，类型不对的字段与条目丢掉。
 * 值来自旧版界面自己写的数据，类型本来相同；这里按界面渲染与发送要用的字段再核一遍。
 * @returns 有内容的字段；都没有时为 undefined。
 */
export function importedLocalState(value: unknown): SessionLocalState | undefined {
  if (!isRecord(value)) return undefined;
  const state: Record<string, unknown> = {};
  if (typeof value.draft === "string" && value.draft !== "") state.draft = value.draft;
  if (value.draftGoal === true) state.draftGoal = true;
  for (const [field, check] of Object.entries(ENTRY_CHECKS)) {
    const entries = Array.isArray(value[field]) ? (value[field] as unknown[]).filter((entry) => isRecord(entry) && check(entry)) : [];
    if (entries.length > 0) state[field] = entries;
  }
  const history = Array.isArray(value.promptHistory) ? value.promptHistory.filter((entry): entry is string => typeof entry === "string" && entry !== "") : [];
  if (history.length > 0) state.promptHistory = history;
  return Object.keys(state).length > 0 ? state as SessionLocalState : undefined;
}

/**
 * 把导入的本机状态并进一个会话（或偏好里还没出现的会话的那一份）：只填空着的字段，新版里已经有的（用户在新版里写过的草稿等）不动。
 * @returns 填进去的字段数。
 */
export function fillLocalState(target: SessionLocalState, imported: SessionLocalState): number {
  let filled = 0;
  for (const field of SESSION_DRAFT_FIELDS) {
    if (target[field] !== undefined) continue;
    copyDefined(imported, target, [field]);
    if (target[field] !== undefined) filled += 1;
  }
  return filled;
}

/**
 * 旧版记在本机的未读（`unreadAfterStream`）：偏好里存过的与导入器给出的都是这个字段。已读状态改由宿主记之后
 * 只在迁移时读它一次（workspace 的 migrateLegacyUnread 与 mergeImported）。
 */
export function legacyUnread(saved: unknown): boolean {
  return isRecord(saved) && saved.unreadAfterStream === true;
}
