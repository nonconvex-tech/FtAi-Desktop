/**
 * 会话与项目目录的 Rust 宿主实现，由两个来源合成：Agent 核心经 `catalog.watch` 推的会话列表
 * （每行是 HostSession 的会话部分），与 workspace 插件经 `workspace.watch` 推的工作区登记（项目、会话归属、归档与置顶），
 * 再按 sessions 插件的侧聊记录（side-chats.rust.ts）把侧聊分出去；三者都到齐之前目录未就绪。
 *
 * 会话的创建（有项目时建在项目里）、改名与模型、权限在 Agent 核心；归档、置顶与项目的增改删改工作区登记，变化随推送回到目录。
 * 联网搜索开关与数据源勾选由各自的插件记在会话日志里（会话不在内存里时宿主先读进来），当前值随目录回来。
 *
 * 加过的远程设备（remote-devices.ts）各订一份会话列表与工作区登记，合进同一份目录，会话与项目带上 `device`，并登记进
 * placement.ts，之后带它们 id 的调用就转到那台设备。远程设备上没有侧聊（侧聊记录在本机的 sessions 插件里，不对控制端放开）。
 * 远程设备的目录还没到、或断开时，它的会话与项目先不出现，不影响本机的目录就绪。
 */
import { ProjectNameConflictError, type ProjectCatalog, type ProjectService, type RemoteDirectory } from "@/services/project.service";
import type { HostSession, SessionCatalog, SessionService } from "@/services/session.service";
import { readStateOf, toHostProject, workspaceMembership } from "./session-catalog";
import { logger } from "@/lib/logger";
import type { SessionSearchHit, SessionSearchResult } from "@/types/host/session-search";
import { presetOfMode } from "./permission-presets";
import type { CatalogSession, CatalogSnapshot, PermissionPresetParams, SelectModelParams, SessionRun, WorkspaceSnapshot, WorkspaceView } from "./protocol";
import { RustHostError, rustRequest, rustWatch } from "./rust-client";
import { onSideChatsChanged, sideChatIndex } from "./side-chats.rust";
import { placeProject, placeSession } from "./placement";
import { devicesSupporting, onEachDevice } from "./remote-devices";

let latest: CatalogSnapshot | undefined;
let workspaces: WorkspaceSnapshot | undefined;
const sessionHandlers = new Set<(catalog: SessionCatalog) => void>();
const projectHandlers = new Set<(catalog: ProjectCatalog) => void>();
const runHandlers = new Set<(runs: SessionRun[]) => void>();
let watching = false;
/** 上一次目录的会话列表里的 id：正在分叉侧聊时据此认出新出现的分叉子会话。 */
let listed: ReadonlySet<string> = new Set();

/** 一台远程设备的目录：两个来源各自到了就有。 */
interface RemoteCatalog {
  catalog?: CatalogSnapshot;
  workspaces?: WorkspaceSnapshot;
}
const remotes = new Map<string, RemoteCatalog>();

/** 计算新旧目录快照之间消失的会话 id，用于通知工作区清理被永久删除（含跨窗口/远程设备删除）的会话。 */
function diffRemovedSessions(previous: CatalogSnapshot | undefined, next: CatalogSnapshot): string[] {
  if (!previous?.sessions.length) return [];
  const present = new Set(next.sessions.map((session) => session.id));
  const removed: string[] = [];
  for (const session of previous.sessions) {
    if (!present.has(session.id) && !sideChatIndex.has(session.id)) removed.push(session.id);
  }
  return removed;
}

/** 跟随加过的远程设备：新加的开始订阅，撤掉的停掉并从目录里拿走。 */
function followDevices(): void {
  onEachDevice((device) => {
    const remote: RemoteCatalog = {};
    remotes.set(device, remote);
    const stops = [
      rustWatch<CatalogSnapshot>("catalog.watch", null, (snapshot) => {
        const removed = diffRemovedSessions(remote.catalog, snapshot);
        remote.catalog = snapshot;
        publishAll(removed);
      }, device),
      rustWatch<WorkspaceSnapshot>("workspace.watch", null, (snapshot) => {
        remote.workspaces = snapshot;
        publishAll();
      }, device),
    ];
    return () => {
      for (const stop of stops) stop();
      remotes.delete(device);
      publishAll();
    };
  });
}

function publishAll(removedSessionIds?: readonly string[]): void {
  publishSessions(removedSessionIds);
  const projects = projectCatalog();
  for (const handler of projectHandlers) handler(projects);
  for (const handler of runHandlers) handler(allRuns());
}

/** 本机与各远程设备上的运行状态。 */
function allRuns(): SessionRun[] {
  const runs = [...(latest?.runs ?? [])];
  for (const remote of remotes.values()) runs.push(...(remote.catalog?.runs ?? []));
  return runs;
}

/** 一台远程设备上的会话（带上设备），两个来源都到了才有。 */
function remoteSessions(device: string, remote: RemoteCatalog): HostSession[] {
  if (remote.catalog === undefined || remote.workspaces === undefined) return [];
  const membership = workspaceMembership(remote.workspaces.workspaces, remote.workspaces.archivedSessionIds, remote.workspaces.pinnedSessionIds);
  const workspaces = remote.workspaces;
  return remote.catalog.sessions.map(({ parentSessionId: _parent, blank: _blank, lastTurnEnd, ...session }) => {
    placeSession(session.id, device);
    // 旧版宿主的目录没有 `app` 这一列，也不记已读（没有 readState，界面不显示它的未读与出错）
    const readState = readStateOf(workspaces, { id: session.id, lastTurnEnd });
    return { ...session, app: session.app ?? null, ...membership(session.id), device, ...(readState ? { readState } : {}) };
  });
}

/**
 * 合成会话目录。侧聊不进会话列表，归档的侧聊不会再打开，不列出；正在分叉侧聊的会话新出现的分叉子会话（不在上一次的
 * 会话列表里）多半就是那个侧聊，等分叉返回、知道它是不是侧聊之后再列出。
 */
function sessionCatalog(): SessionCatalog {
  if (latest === undefined || workspaces === undefined || !sideChatIndex.loaded) return { ready: false, sessions: [], sideChats: [] };
  const membership = workspaceMembership(workspaces.workspaces, workspaces.archivedSessionIds, workspaces.pinnedSessionIds);
  const sessions: HostSession[] = [];
  const sideChats: HostSession[] = [];
  for (const { parentSessionId, blank: _blank, lastTurnEnd, ...session } of latest.sessions) {
    const readState = readStateOf(workspaces, { id: session.id, lastTurnEnd });
    const host: HostSession = { ...session, app: session.app ?? null, ...membership(session.id), ...(readState ? { readState } : {}) };
    if (sideChatIndex.has(session.id)) {
      if (!host.archived) sideChats.push(host);
    } else if (parentSessionId === null || !sideChatIndex.forking(parentSessionId) || listed.has(session.id)) {
      sessions.push(host);
    }
  }
  listed = new Set(sessions.map((session) => session.id));
  for (const [device, remote] of remotes) sessions.push(...remoteSessions(device, remote));
  // 跟随中的设备（含断开的）都算覆盖；移除的设备已从 remotes 里拿走，界面据此删掉它的会话
  return { ready: true, sessions, sideChats, devices: [...remotes.keys()] };
}

function publishSessions(removedSessionIds?: readonly string[]): void {
  const catalog = sessionCatalog();
  const payload = removedSessionIds?.length ? { ...catalog, removedSessionIds } : catalog;
  for (const handler of sessionHandlers) handler(payload);
}

function projectCatalog(): ProjectCatalog {
  if (workspaces === undefined) return { ready: false, projects: [] };
  const projects = workspaces.workspaces.map(toHostProject);
  for (const [device, remote] of remotes) {
    for (const workspace of remote.workspaces?.workspaces ?? []) {
      placeProject(workspace.workspaceId, device);
      projects.push({ ...toHostProject(workspace), device });
    }
  }
  return { ready: true, projects };
}

/** 第一个订阅者到来时开始跟随两个来源，之后常驻（页面整个生命周期都要）。登记没变时不重推项目目录。 */
function ensureWatching(): void {
  if (watching) return;
  watching = true;
  rustWatch<CatalogSnapshot>("catalog.watch", null, (snapshot) => {
    const removed = diffRemovedSessions(latest, snapshot);
    latest = snapshot;
    publishSessions(removed);
    for (const handler of runHandlers) handler(allRuns());
  });
  rustWatch<WorkspaceSnapshot>("workspace.watch", null, (snapshot) => {
    workspaces = snapshot;
    publishSessions();
    const projects = projectCatalog();
    for (const handler of projectHandlers) handler(projects);
  });
  onSideChatsChanged(publishSessions);
  followDevices();
}

/** 订阅宿主上各会话的运行状态（随目录一起推送）；对话服务据此发现不是界面发起的运行。 */
export function onSessionRuns(handler: (runs: SessionRun[]) => void): () => void {
  runHandlers.add(handler);
  if (latest !== undefined) handler(allRuns());
  ensureWatching();
  return () => { runHandlers.delete(handler); };
}

/** 本机与各远程设备目录里的这个会话。 */
function listedSession(sessionId: string): CatalogSession | undefined {
  const local = latest?.sessions.find((session) => session.id === sessionId);
  if (local !== undefined) return local;
  for (const remote of remotes.values()) {
    const found = remote.catalog?.sessions.find((session) => session.id === sessionId);
    if (found !== undefined) return found;
  }
  return undefined;
}

/** 会话在宿主目录里的标题；没有标题或目录里还没有它时为 undefined。 */
export function sessionTitle(sessionId: string): string | undefined {
  return listedSession(sessionId)?.title ?? undefined;
}

/** 宿主目录里已经有这个会话（含侧聊）：还没在宿主上建出来的新对话没有。 */
export function sessionListed(sessionId: string): boolean {
  return listedSession(sessionId) !== undefined;
}

/** 会话当前的工作目录（命令卡片显示用）；目录里还没有它时为 undefined。 */
export function sessionCwd(sessionId: string): string | undefined {
  return listedSession(sessionId)?.cwd;
}

const SEARCH_METHOD = "session.search";

export const sessionServiceRust: SessionService = {
  onCatalogChanged(handler) {
    sessionHandlers.add(handler);
    handler(sessionCatalog());
    ensureWatching();
    return () => { sessionHandlers.delete(handler); };
  },

  async refresh() {},

  // 建在远程设备上的先登记：之后带这个会话 id 的调用（发送、跟随）都转到那台设备
  async create(sessionId, projectId, device, agentPreset) {
    if (device !== undefined) placeSession(sessionId, device);
    // 预设是本机的：远程设备上的会话用那台设备的默认预设
    const preset = device === undefined && agentPreset !== undefined ? { agentPreset } : {};
    await rustRequest("session.create", { sessionId, ...(projectId !== null ? { projectId } : {}), ...preset }, undefined, device);
  },

  async search(query, onResult, signal) {
    const hits: SessionSearchHit[] = [];
    let indexing = false;
    const searchOn = async (device?: string): Promise<void> => {
      try {
        const result = await rustRequest<SessionSearchResult>(SEARCH_METHOD, { query }, signal, device);
        hits.push(...result.hits);
        indexing ||= result.indexing;
      } catch (error) {
        // 远程设备断开是常事，不记；本机的只记错误码，不记搜索词
        if (device !== undefined) return;
        if (!signal.aborted) logger.warn("[RustHost] 会话搜索失败", { code: error instanceof RustHostError ? error.code : "unknown" });
      }
      if (!signal.aborted) onResult({ hits: [...hits], indexing });
    };
    await Promise.all([searchOn(), ...devicesSupporting(SEARCH_METHOD).map(searchOn)]);
  },

  async rename(sessionId, title) {
    await rustRequest("session.rename", { sessionId, title });
  },

  // 宿主不许归档正在运行的会话；界面上的归档意味着放下它，所以让宿主先停下
  async archive(sessionId) {
    await rustRequest("workspace.archiveSession", { sessionId, stopActivity: true });
  },
  async unarchive(sessionId) {
    await rustRequest("workspace.unarchiveSession", { sessionId });
  },
  // 永久删除同样先让宿主停下该会话的在途轮次、后台任务、子 agent 与已安排任务
  async delete(sessionId) {
    await rustRequest("session.delete", { sessionId, stopActivity: true });
  },
  async pin(sessionId) {
    await rustRequest("workspace.pinSession", { sessionId });
  },
  async unpin(sessionId) {
    await rustRequest("workspace.unpinSession", { sessionId });
  },
  async markRead(sessionId) {
    await rustRequest("workspace.markSessionRead", { sessionId });
  },
  async markUnread(sessionId) {
    await rustRequest("workspace.markSessionUnread", { sessionId });
  },
  // 发送时 session.prompt 的 setup 还会再对齐一次；已安排任务的后台投递没有 setup，靠这里先记下的模型与权限
  async selectModel(sessionId, choice) {
    const params: SelectModelParams = {
      sessionId,
      provider: choice.providerName,
      model: choice.model,
      ...(choice.reasoningEffort === undefined ? {} : { reasoningEffort: choice.reasoningEffort }),
    };
    await rustRequest("session.selectModel", params);
  },
  async setPermissionMode(sessionId, mode) {
    const params: PermissionPresetParams = { sessionId, preset: presetOfMode(mode) };
    await rustRequest("session.setPermissionPreset", params);
  },
  async setWebSearchEnabled(sessionId, enabled) {
    await rustRequest("ftaiWebSearch.setEnabled", { sessionId, enabled });
  },
  async setDataSourceSelections(sessionId, selections) {
    await rustRequest("ftaiDataSources.setSelections", { sessionId, selections });
  },
};

/** 重名时给界面分得出的错误。 */
function projectError(error: unknown): unknown {
  return error instanceof RustHostError && error.code === "workspace/name-conflict" ? new ProjectNameConflictError() : error;
}

export const projectServiceRust: ProjectService = {
  onCatalogChanged(handler) {
    projectHandlers.add(handler);
    handler(projectCatalog());
    ensureWatching();
    return () => { projectHandlers.delete(handler); };
  },

  /** 登记目录（新登记的排到最前，同 0.12）；目录已登记过时返回原项目。 */
  async create(folderPath, device) {
    try {
      const { workspace } = await rustRequest<{ workspace: WorkspaceView; created: boolean }>("workspace.create", { path: folderPath }, undefined, device);
      if (device === undefined) return toHostProject(workspace);
      placeProject(workspace.workspaceId, device);
      return { ...toHostProject(workspace), device };
    } catch (error) {
      throw projectError(error);
    }
  },

  listDirectories(device, path, showHidden) {
    return rustRequest<RemoteDirectory>("workspace.listDirs", { ...(path === undefined ? {} : { path }), showHidden }, undefined, device);
  },

  async rename(projectId, name) {
    try {
      await rustRequest("workspace.rename", { workspaceId: projectId, title: name });
    } catch (error) {
      throw projectError(error);
    }
  },

  async remove(projectId) {
    await rustRequest("workspace.delete", { workspaceId: projectId });
  },

  async reorder(projectId, beforeProjectId) {
    await rustRequest("workspace.insertBefore", {
      workspaceId: projectId,
      beforeWorkspaceId: beforeProjectId,
    });
  },
};
