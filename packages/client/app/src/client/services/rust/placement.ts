/**
 * 会话与项目落在哪台远程设备上（docs/rust-host/remote-control.md「桌面控制端路由与边界」）。会话 id 由界面生成、项目 id 由宿主生成，都是
 * UUID，跨设备不撞，所以调用里带的会话、项目 id 就能定出设备，服务函数不用另带设备参数。本机的不记：查不到就是本机。
 *
 * 由会话目录（session.service.rust.ts）按各设备推来的目录登记，新建在远程设备上的会话由建它的地方先登记。纯数据，不做 IO。
 */

const sessions = new Map<string, string>();
const projects = new Map<string, string>();

/** 登记一个会话在远程设备 `device` 上。 */
export function placeSession(sessionId: string, device: string): void {
  sessions.set(sessionId, device);
}

/** 登记一个项目在远程设备 `device` 上。 */
export function placeProject(projectId: string, device: string): void {
  projects.set(projectId, device);
}

/** 远程设备撤掉了：它的会话与项目不再登记。 */
export function forgetDevice(device: string): void {
  for (const [id, placed] of sessions) if (placed === device) sessions.delete(id);
  for (const [id, placed] of projects) if (placed === device) projects.delete(id);
}

/** 会话所在的远程设备；本机的会话为 undefined。 */
export function sessionDevice(sessionId: string): string | undefined {
  return sessions.get(sessionId);
}

/** 项目所在的远程设备；本机的项目为 undefined。 */
export function projectDevice(projectId: string): string | undefined {
  return projects.get(projectId);
}

/** 按调用参数里的会话 id（`sessionId`）或项目 id（`projectId`、`workspaceId`）定设备；都没有或在本机时为 undefined。 */
export function deviceOf(params: unknown): string | undefined {
  if (typeof params !== "object" || params === null) return undefined;
  const { sessionId, projectId, workspaceId } = params as Record<string, unknown>;
  if (typeof sessionId === "string") return sessions.get(sessionId);
  for (const id of [projectId, workspaceId]) if (typeof id === "string" && projects.has(id)) return projects.get(id);
  return undefined;
}
