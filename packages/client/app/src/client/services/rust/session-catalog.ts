/**
 * 工作区登记到界面模型的纯翻译：会话归属（项目、归档、置顶）与项目，会话服务（session.service.rust.ts）用。
 */
import type { HostProject } from "@/services/project.service";
import type { SessionReadState } from "@/types";
import type { CatalogSession, WorkspaceSnapshot, WorkspaceView } from "./protocol";

/** 工作区登记里的会话归属。 */
export interface SessionMembership {
  projectId: string | null;
  archived: boolean;
  pinned: boolean;
}

/**
 * 工作区登记给出的会话归属：会话所在的项目，以及归档集与置顶集。
 * @param workspaces - 按显示顺序的工作区，各带有序的会话归属。
 */
export function workspaceMembership(
  workspaces: readonly { workspaceId: string; sessionIds: readonly string[] }[],
  archivedSessionIds: readonly string[],
  pinnedSessionIds: readonly string[],
): (sessionId: string) => SessionMembership {
  const projectOf = new Map<string, string>();
  for (const workspace of workspaces) {
    for (const sessionId of workspace.sessionIds) projectOf.set(sessionId, workspace.workspaceId);
  }
  const archived = new Set<string>(archivedSessionIds);
  const pinned = new Set<string>(pinnedSessionIds);
  return (sessionId) => ({ projectId: projectOf.get(sessionId) ?? null, archived: archived.has(sessionId), pinned: pinned.has(sessionId) });
}

/** 工作区换成界面的项目（只读这几个字段）。 */
export function toHostProject(workspace: Pick<WorkspaceView, "path" | "title" | "createdAt" | "updatedAt"> & { workspaceId: string }): HostProject {
  return {
    id: workspace.workspaceId,
    name: workspace.title,
    folderPath: workspace.path,
    createdAt: Date.parse(workspace.createdAt),
    updatedAt: Date.parse(workspace.updatedAt),
  };
}

/**
 * 会话的已读状态：目录行的最近一轮结束，加工作区登记里的已读时间与手动标的未读（没有记录的按 `readSince` 读过）。
 * 宿主不记已读（旧版，登记里没有 `readSince` 或目录行没有 `lastTurnEnd`）时为 undefined，界面不显示它的未读与出错。
 */
export function readStateOf(workspaces: Pick<WorkspaceSnapshot, "readSince" | "readStates">, row: Pick<CatalogSession, "id" | "lastTurnEnd">): SessionReadState | undefined {
  if (workspaces.readSince === undefined || row.lastTurnEnd === undefined) return undefined;
  const saved = workspaces.readStates?.[row.id];
  return { lastTurnEnd: row.lastTurnEnd, readAt: saved?.readAt ?? workspaces.readSince, markedUnread: saved?.markedUnread === true };
}
