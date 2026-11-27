import type { Project, Session, WorktreeActiveWorkspace } from "../types"

/** 会话工作区解析结果 */
export interface SessionWorkspace {
  /** 会话生效的工作目录；空串表示未知（由后端回退全局默认目录） */
  cwd: string
  /** cwd 是否出自项目工作区——Git 面板等 git 操作能力的解锁信号 */
  isProjectWorkspace: boolean
}

interface NormalizedAbsolutePath {
  /** 保留原始大小写的词法归一化结果，用于安全提取相对后缀。 */
  value: string
  /** Windows/UNC 使用折叠大小写后的比较值。 */
  comparisonValue: string
  caseInsensitive: boolean
}

/**
 * 仅做词法归一化，不访问文件系统：已清理目录本身可能不存在，不能依赖 realpath。
 * Windows 盘符与 UNC 路径按不区分大小写比较；`.` 会折叠，任何 `..` 都直接拒绝，
 * 避免检查路径与真正交给运行时的 cwd 因中间目录或 symlink 产生不同语义。
 */
function normalizeAbsolutePath(path: string): NormalizedAbsolutePath | null {
  const source = path.trim().replace(/\\/g, "/")
  const drive = /^([a-zA-Z]:)\//.exec(source)
  const unc = source.startsWith("//")
  const unix = source.startsWith("/") && !unc
  if (!drive && !unc && !unix) return null

  const prefix = drive ? `${drive[1]}/` : unc ? "//" : "/"
  const rest = drive ? source.slice(drive[0].length) : source.slice(prefix.length)
  const segments: string[] = []
  for (const segment of rest.split("/")) {
    if (!segment || segment === ".") continue
    if (segment === "..") {
      return null
    }
    segments.push(segment)
  }
  const value = segments.length ? `${prefix}${segments.join("/")}` : prefix
  const caseInsensitive = Boolean(drive || unc)
  return {
    value,
    comparisonValue: caseInsensitive ? value.toLocaleLowerCase("en-US") : value,
    caseInsensitive,
  }
}

/** 候选路径是否等于根目录或位于其下；路径不存在时也能安全判断。 */
export function isPathWithin(root: string, candidate: string): boolean {
  const normalizedRoot = normalizeAbsolutePath(root)
  const normalizedCandidate = normalizeAbsolutePath(candidate)
  if (!normalizedRoot || !normalizedCandidate) return false
  if (normalizedRoot.caseInsensitive !== normalizedCandidate.caseInsensitive) return false
  if (normalizedCandidate.comparisonValue === normalizedRoot.comparisonValue) return true
  const prefix = normalizedRoot.comparisonValue.endsWith("/")
    ? normalizedRoot.comparisonValue
    : `${normalizedRoot.comparisonValue}/`
  return normalizedCandidate.comparisonValue.startsWith(prefix)
}

/** 提取候选 cwd 相对 source worktree 的安全词法后缀；越界或格式异常返回 null。 */
function workspaceRelativeCwd(sourceRoot: string, candidate: string): string | null {
  const normalizedRoot = normalizeAbsolutePath(sourceRoot)
  const normalizedCandidate = normalizeAbsolutePath(candidate)
  if (!normalizedRoot || !normalizedCandidate) return null
  if (normalizedRoot.caseInsensitive !== normalizedCandidate.caseInsensitive) return null
  if (normalizedCandidate.comparisonValue === normalizedRoot.comparisonValue) return ""
  const prefix = normalizedRoot.comparisonValue.endsWith("/")
    ? normalizedRoot.comparisonValue
    : `${normalizedRoot.comparisonValue}/`
  if (!normalizedCandidate.comparisonValue.startsWith(prefix)) return null
  return normalizedCandidate.value.slice(prefix.length)
}

/**
 * 把 thread 在源 worktree 内的 cwd 映射到目标的同一相对位置。这里只做词法计算，
 * 不要求目标已经存在；后续真实发送仍由后端按文件系统现状校验。
 */
export function remapWorktreeCwd(
  sourceRoot: string,
  targetRoot: string,
  currentCwd: string | null | undefined,
): string {
  if (!currentCwd) return targetRoot
  const relative = workspaceRelativeCwd(sourceRoot, currentCwd)
  if (relative === null || relative === "") return targetRoot
  const separator = targetRoot.includes("\\") && !targetRoot.includes("/") ? "\\" : "/"
  const trimmedTarget = targetRoot.replace(/[\\/]+$/, "")
  return `${trimmedTarget}${separator}${relative.replace(/\//g, separator)}`
}

/**
 * worktree thread 可能把 cwd 固定在工作树内的子目录。优先保留该真实 cwd；
 * 旧数据缺失、路径越界或格式异常时才回退到工作树根目录。
 */
export function resolveWorktreeSessionCwd(session: Session): string | null {
  const worktreeRoot = session.worktree?.path
  if (!worktreeRoot) return null
  const rememberedCwd = session.worktree?.cwd
  if (rememberedCwd && isPathWithin(worktreeRoot, rememberedCwd)) return rememberedCwd
  if (session.cwd && isPathWithin(worktreeRoot, session.cwd)) return session.cwd
  return worktreeRoot
}

function isValidDisplacedCheckout(value: unknown): boolean {
  if (!value || typeof value !== "object") return false
  const checkout = value as Record<string, unknown>
  return (checkout.kind === "branch" && typeof checkout.branch === "string" && !!checkout.branch)
    || (checkout.kind === "detached" && typeof checkout.head === "string" && !!checkout.head)
}

/**
 * 持久数据可能来自旧版字符串枚举：`worktree` 表示托管工作树，`base` 虽曾表示
 * 基准工作区，却没有新式 Local 必需的 displacedCheckout。未知或不完整形态统一
 * 安全收敛到 managed，不能猜测任务分支已经迁移。
 */
export function normalizeWorktreeActiveWorkspace(value: unknown): WorktreeActiveWorkspace {
  if (value && typeof value === "object") {
    const workspace = value as Record<string, unknown>
    if (workspace.kind === "managed") return value as WorktreeActiveWorkspace
    if (
      workspace.kind === "local"
      && typeof workspace.path === "string"
      && !!workspace.path
      && (workspace.cwd === undefined || typeof workspace.cwd === "string")
      && isValidDisplacedCheckout(workspace.displacedCheckout)
    ) {
      return value as WorktreeActiveWorkspace
    }
  }
  return { kind: "managed" }
}

/** 旧会话或异常持久数据均按仍在原托管工作树中解释。 */
export function worktreeActiveWorkspace(session: Session | null | undefined) {
  return normalizeWorktreeActiveWorkspace(session?.worktree?.activeWorkspace)
}

/** Handoff 后绑定仍保留，但当前工具执行目录可能已经位于另一个 Local worktree。 */
export function isManagedWorktreeActive(session: Session | null | undefined): boolean {
  return !!session?.worktree && worktreeActiveWorkspace(session).kind === "managed"
}

/** 托管 worktree 的根目录（宿主给的）。启动时由 worktree 设置读一次；读到之前为空，下面那条规则不生效。 */
let managedWorktreeRoot = ""

export function setManagedWorktreeRoot(root: string): void {
  managedWorktreeRoot = root
}

/** 目录在托管 worktree 里（根目录还没读到时为否）。 */
export function isInManagedWorktree(path: string | undefined): boolean {
  return !!managedWorktreeRoot && !!path && isPathWithin(managedWorktreeRoot, path)
}

// 工作区解析：cwd 与「它是否为项目工作区」必须出自同一次计算。
// 若拆成两处独立判断（如仅凭 projectId 判断解锁），项目被删除/未加载/
// 无 folderPath 时 cwd 会静默回退到 session.cwd（公共默认目录），
// 而解锁信号仍为真，git 操作就会打在公共目录上。
export function resolveSessionWorkspace(
  session: Session | null | undefined,
  projects: Project[],
): SessionWorkspace {
  // 侧聊的工作目录由宿主随分叉从主对话继承（可能是 worktree）；侧聊没有 worktree 绑定，不能按 projectId
  // 回退到项目根目录，否则发送前对齐工作目录时会把它切回另一个 checkout。
  if (session?.ephemeralKind === "sideChat" && session.cwd) {
    return { cwd: session.cwd, isProjectWorkspace: !!session.projectId }
  }
  // 自动清理只移除物理目录，不迁移 thread 的工作区身份。即使目录已被快照删除，
  // cwd 仍保持原 worktree 路径；文件与 Git 面板据实显示 ENOENT / 非仓库，直到恢复。
  if (session?.worktree) {
    const active = worktreeActiveWorkspace(session)
    if (active.kind === "local") {
      const cwd = active.cwd && isPathWithin(active.path, active.cwd) ? active.cwd : active.path
      return { cwd, isProjectWorkspace: true }
    }
    return { cwd: resolveWorktreeSessionCwd(session) ?? session.worktree.path, isProjectWorkspace: true }
  }
  if (session?.projectId) {
    const projectCwd = projects.find((project) => project.id === session.projectId)?.folderPath
    // 插件建在项目里、再换到托管 worktree 干活的会话（如主动助理的工单）：界面没有它的 worktree 绑定，当前目录以宿主为准。
    // 退回项目根目录的话，发送前对齐目录会把它切回用户自己的检出，文件与 Git 面板也看错地方
    if (projectCwd && isInManagedWorktree(session.cwd)) return { cwd: session.cwd!, isProjectWorkspace: true }
    if (projectCwd) return { cwd: projectCwd, isProjectWorkspace: true }
  }
  return { cwd: session?.cwd || "", isProjectWorkspace: false }
}
