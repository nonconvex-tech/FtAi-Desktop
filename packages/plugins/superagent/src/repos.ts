/** 工作区的仓库：按 `origin` 的地址认出托管地址与项目路径。 */
import { readFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'

/** 解析 git 的远程地址：`git@host:group/proj.git`、`ssh://git@host:22/group/proj`、`https://host/group/proj.git`。认不出时为 null。 */
export function parseRemote(url: string): { host: string; project: string } | null {
  const trimmed = url.trim()
  const scp = /^[^@/\s]+@([^:/\s]+):(?!\/)(.+?)(?:\.git)?\/?$/.exec(trimmed)
  if (scp) return { host: scp[1]!.toLowerCase(), project: scp[2]! }
  try {
    const parsed = new URL(trimmed)
    if (!['http:', 'https:', 'ssh:', 'git:'].includes(parsed.protocol)) return null
    const project = decodeURIComponent(parsed.pathname).replace(/^\/+/, '').replace(/\/+$/, '').replace(/\.git$/, '')
    return project.includes('/') ? { host: parsed.hostname.toLowerCase(), project } : null
  } catch {
    return null
  }
}

/** 从 git 配置文本里取 `origin` 的地址；没有 origin 时取第一个远程。 */
export function originUrl(config: string): string | null {
  let current: string | null = null
  const urls = new Map<string, string>()
  for (const line of config.split(/\r?\n/)) {
    const section = /^\s*\[remote\s+"([^"]+)"\]/.exec(line)
    if (section) { current = section[1]!; continue }
    if (/^\s*\[/.test(line)) { current = null; continue }
    const url = current && /^\s*url\s*=\s*(.+?)\s*$/.exec(line)
    if (url && !urls.has(current!)) urls.set(current!, url[1]!)
  }
  return urls.get('origin') ?? urls.values().next().value ?? null
}

/** 读仓库的远程：`.git` 是文件（worktree、子模块）时跟到它指的目录的 `commondir`。读不到时为 null。 */
export async function repoRemote(path: string): Promise<{ host: string; project: string } | null> {
  try {
    let gitDir = join(path, '.git')
    const pointer = await readFile(gitDir, 'utf8').catch(() => null)
    if (pointer !== null) {
      const target = /^gitdir:\s*(.+)$/m.exec(pointer)?.[1]?.trim()
      if (!target) return null
      gitDir = resolve(path, target)
      const common = (await readFile(join(gitDir, 'commondir'), 'utf8').catch(() => null))?.trim()
      if (common) gitDir = resolve(gitDir, common)
    }
    const url = originUrl(await readFile(join(gitDir, 'config'), 'utf8'))
    return url ? parseRemote(url) : null
  } catch {
    return null
  }
}

/**
 * Git 事件的线程（`git:<地址>:<项目>#1`、`!1` 或 `:ci:…`）落在哪个勾选的仓库：按 origin 的地址与项目路径认，认不出或不是 Git 线程时为 null。
 * 主会话开工单没给仓库时用它补上，工单才有 worktree、会话才归到这个仓库所在的项目。
 */
export async function repoOfThread(repos: readonly { path: string }[], thread: string): Promise<string | null> {
  // 项目路径里没有 `:`、`#`、`!`，到第一个这样的字符为止
  const match = /^git:([^:]+):([^:#!]+)/.exec(thread)
  if (!match) return null
  const host = match[1]!.toLowerCase(), project = match[2]!.toLowerCase()
  for (const repo of repos) {
    const remote = await repoRemote(repo.path)
    if (remote && remote.host.toLowerCase() === host && remote.project.toLowerCase() === project) return repo.path
  }
  return null
}
