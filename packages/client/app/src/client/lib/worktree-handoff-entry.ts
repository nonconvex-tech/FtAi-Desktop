import type { Project, Session } from "../types"
import { worktreeActiveWorkspace } from "./workspace.ts"

/** 标题栏入口的三种去向，决定点「另一侧」时打开哪种弹窗 */
export type WorktreeHandoffMode = "create" | "toLocal" | "toManaged"

/** 下拉里的一项 */
export interface WorktreeHandoffMenuOption {
  kind: "local" | "worktree"
  /** 会话当前就在这一侧 */
  checked: boolean
  /** 能否选它；false 时下拉项禁用并在 tooltip 里给原因 */
  enabled: boolean
}

/**
 * 新对话页（intro 态）：输入框旁已有启动选择器，标题栏入口必须让位，
 * 否则同一功能出现两个入口。两侧共用此判定，不各自实现。
 *
 * 带上 isStreaming 而不是只看 pending：首条消息发出后会话尚未落地（pending 仍为真），
 * 但输入框已经从 intro 态切回普通态，此时标题栏入口应当跟着出现。
 */
export function isIntroSession(
  session: Session | null | undefined,
  isStreaming: boolean,
): boolean {
  return !!session?.pending && !isStreaming
}

/** 会话对应的项目根目录；空串表示无法解析（无项目 / 项目已删 / 无 folderPath） */
export function worktreeHandoffProjectPath(
  session: Session | null | undefined,
  projects: Project[],
): string {
  // worktree.projectPath 是冗余存储，项目记录被删后仍要能定位主仓库，故优先。
  if (session?.worktree?.projectPath) return session.worktree.projectPath
  const projectId = session?.projectId
  if (!projectId) return ""
  return projects.find((project) => project.id === projectId)?.folderPath ?? ""
}

/**
 * 入口是否出现。四个条件全部同步可得，不含任何探测——
 * 存在性一旦依赖异步结果，切换会话时就会闪。
 *
 * 收 projects 而不是收算好的路径：判定与路径解析必须出自同一次计算，
 * 否则调用方各解析一份，迟早漂移（同 resolveSessionWorkspace 的理由）。
 */
export function worktreeHandoffEntryVisible(input: {
  isChatView: boolean
  session: Session | null | undefined
  projects: Project[]
  isStreaming: boolean
}): boolean {
  if (!input.isChatView) return false
  if (!input.session) return false
  if (isIntroSession(input.session, input.isStreaming)) return false
  return !!worktreeHandoffProjectPath(input.session, input.projects)
}

/**
 * 触发器是否禁用。只留并发保护；「能不能建 worktree」下沉到下拉项——
 * 那是需要探测才知道的事，放在这里会让入口的启用态随异步结果跳变。
 */
export function worktreeHandoffEntryDisabled(input: {
  session: Session | null | undefined
  isBusy: boolean
  isHandoffRunning: boolean
}): boolean {
  const session = input.session
  if (!session) return true
  return !!session.pending
    || !!session.worktreeCreationFailure
    || input.isBusy
    || input.isHandoffRunning
}

/** 会话当前处境决定下拉选中哪一项、点另一项会打开哪种弹窗 */
export function worktreeHandoffMode(
  session: Session | null | undefined,
): WorktreeHandoffMode {
  if (!session?.worktree) return "create"
  return worktreeActiveWorkspace(session).kind === "managed" ? "toLocal" : "toManaged"
}

/** 仓库没有任何提交（refs/heads 为空）时无法创建 worktree：git 没有提交对象可检出 */
export function canCreateWorktree(
  options: { localBranches: string[] } | null | undefined,
): boolean {
  return (options?.localBranches.length ?? 0) > 0
}

/**
 * 下拉两项的状态；顺序固定为 [本地, 工作树]。
 *
 * canCreate 只作用于 create 模式：另外两种模式下工作树已经存在，
 * 交接回去不需要再判「建不建得出来」。
 */
export function worktreeHandoffMenuOptions(input: {
  mode: WorktreeHandoffMode
  canCreate: boolean
}): [WorktreeHandoffMenuOption, WorktreeHandoffMenuOption] {
  const onWorktree = input.mode === "toLocal"
  return [
    { kind: "local", checked: !onWorktree, enabled: true },
    {
      kind: "worktree",
      checked: onWorktree,
      enabled: input.mode === "create" ? input.canCreate : true,
    },
  ]
}
