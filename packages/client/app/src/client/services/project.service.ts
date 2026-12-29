import type { Project } from "@/types"
import type { UnlistenFn } from "@/lib/ipc"

/** 宿主登记的项目（工作区），按宿主记录的顺序排列。置顶不在其中（只存在渲染进程的偏好里）。 */
export type HostProject = Omit<Project, "pinned">

export interface ProjectCatalog {
  /** 宿主的工作区登记已到齐；之前的空列表不代表没有项目。 */
  ready: boolean
  projects: HostProject[]
}

/** 改名或新建时，名字与另一个项目相同（宿主要求项目不重名）。 */
export class ProjectNameConflictError extends Error {
  constructor() {
    super("project_name_conflict")
    this.name = "ProjectNameConflictError"
  }
}

/** 远程设备上的一个目录与它的子目录；路径都是那台设备上的真实路径。 */
export interface RemoteDirectory {
  path: string
  /** 上一级；根目录没有。 */
  parent: string | null
  /** 那台设备的主目录；读不到时为 null。 */
  home: string | null
  entries: { name: string; path: string }[]
  /** 子目录太多，没有列全。 */
  truncated: boolean
}

/** 项目即宿主登记的工作区：目录、名字与顺序。变更兑现后，结果随项目目录推送回来。 */
export interface ProjectService {
  /** 订阅项目目录；订阅时立即以当前值回调一次，之后每次变化回调一次。 */
  onCatalogChanged(handler: (catalog: ProjectCatalog) => void): UnlistenFn
  /** 登记一个已存在的目录为项目（名字取目录名），排在最前；目录已登记过时返回原项目。 */
  /** `device` 给出时登记在那台远程设备上（路径是那台设备上的）。 */
  create(folderPath: string, device?: string): Promise<HostProject>
  /** 列出远程设备上一个目录的子目录，不给 `path` 时是主目录；那台设备要支持（`remoteListsDirectories`）。 */
  listDirectories(device: string, path: string | undefined, showHidden: boolean): Promise<RemoteDirectory>
  /** 同名时抛 {@link ProjectNameConflictError}。 */
  rename(projectId: string, name: string): Promise<void>
  /** 撤销登记；目录里的文件不动，项目里的会话不再属于任何项目。 */
  remove(projectId: string): Promise<void>
  /** 调整项目在所属设备上的显示顺序：`beforeProjectId` 为 `null` 时移到末尾。 */
  reorder(projectId: string, beforeProjectId: string | null): Promise<void>
}
